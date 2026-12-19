// `node pull-the-plug.ts [--step <name>] [--hold | --no-hold] [--night YYYY-MM-DD] [--stuck <n>] [--clean]`:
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
//      SIGKILLs it mid-job at a crash point. No row is ever written by hand.
//      An outage whose worker ended before its crash point (the order escaped)
//      is followed by another at the same crash point, up to OUTAGE_RETRIES
//      more times; the report lists every escape and the worker's reason;
//   3. starts a keyless night with crew/run-night.ts as a child process;
//   4. kills the crew's process tree inside the step (`probe` unless --step
//      names another) with SIGKILL (on Windows `taskkill /T /F`, which is
//      what Node's SIGKILL is there), as a pulled plug would. For sweep,
//      resurrect and report, which can be over in milliseconds, the crew is
//      held at the start of the step (AFTERLIFE_NIGHT_HOLD_IN, crew/night.ts):
//      it writes the step's started line, prints a marker and waits, and the
//      kill lands there, before any of the step's work. For probe, operate and
//      gate the drill watches runs/night-shift.jsonl and kills mid-work, which
//      tests more. --hold and --no-hold choose either way for any step. The
//      hold is set on the crew's first run only, never on the restart;
//   5. starts the crew again, which resumes from its last checkpoint, and
//      waits for the night to finish;
//   6. prints the log lines just before and after the kill, the resume line,
//      and the proof: every step's started and finished lines in the log, the
//      checkpoints in checkpoints.jsonl, and the seven invariants on every
//      order it left stuck. Those checks are reads, so each is tried again on
//      a connection error (retryRead); nothing that writes is ever repeated.
//
// The exit code is 0 only when the night finished, the killed step ran again,
// every step before it ran once, no finished step ran twice, and every
// invariant holds on the resurrected orders. The clone is kept for inspection
// and its path printed; --clean deletes it at the end.
//
// Without the hold, the kill lands as soon as the step's `started` line is in
// the log. A step that is over in milliseconds can finish before that; the
// drill then says where the kill landed, suggests --hold, and exits 1.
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
import {
  causeOutage,
  OUTAGE_JOB_ID,
  outageSeed,
  type OrderOutcome,
  type OutagePlan,
  type OutageResult,
} from "./chaos/outage.ts";
import { takeSnapshot } from "./chaos/snapshot.ts";
import { placeNextOrder } from "./chaos/traffic.ts";
import { NIGHT_STEPS, type NightStepId } from "./crew/agents.ts";
import { WEBHOOK_ENV } from "./crew/clerk/report.ts";
import { afterlifeTimeZone } from "./crew/clerk/time.ts";
import { requireNight } from "./crew/coroner/manifest.ts";
import { STUCK_AFTER_ENV } from "./crew/coroner/sweep.ts";
import { LIVE_ENV } from "./crew/keyless.ts";
import { clockTime, nightLog, nightLogPaths, RUNS_DIR, textLine, type NightLogRecord } from "./crew/log.ts";
import { NIGHT_CRASH_ENV, NIGHT_HOLD_ENV, nightPaths, parseNightHold, STEP_COUNT, stepBefore } from "./crew/night.ts";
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
import { listOrdersByStatus, openShopDb, type OrderStatus } from "./shop/db.ts";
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
/** The steps the crew is held in by default: they can be over before a kill mid-work lands. */
export const HELD_BY_DEFAULT: ReadonlySet<NightStepId> = new Set<NightStepId>(["sweep", "resurrect", "report"]);
/** How many more outages the drill causes at a crash point after one leaves no stuck order. */
export const OUTAGE_RETRIES = 3;
/** How many more times the drill's reads are tried after a connection error. */
export const READ_RETRIES = 3;
/** The wait before the first read is tried again; it doubles for each try after that. */
export const READ_BACKOFF_MS = 250;
/** The errors a read is tried again after: the connection timed out, was refused, or was reset. */
export const RETRIED_CONNECTION_CODES: ReadonlySet<string> = new Set(["ETIMEDOUT", "ECONNREFUSED", "ECONNRESET"]);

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
  NIGHT_HOLD_ENV,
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

/** What the judge asked for. `hold`: whether the crew is held at the start of the step and killed there. */
export type DrillArgs = { step: NightStepId; night: string; stuckOrders: number; clean: boolean; hold: boolean };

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

/** Whether the crew is held at the start of `step` unless --hold or --no-hold says otherwise: for sweep, resurrect and report. */
export function holdByDefault(step: NightStepId): boolean {
  return HELD_BY_DEFAULT.has(step);
}

/** --hold, else --no-hold, else the step's default (holdByDefault). Both at once are refused. */
export function chooseHold(step: NightStepId, hold = false, noHold = false): boolean {
  if (hold && noHold) {
    throw new RangeError("--hold and --no-hold cannot both be given");
  }
  if (hold || noHold) {
    return hold;
  }
  return holdByDefault(step);
}

/**
 * `--step` (default probe), `--hold` or `--no-hold` (default: held for sweep,
 * resurrect and report), `--night` (default: the UTC date of `at`, the shop's
 * clock), `--stuck` (default 3) and `--clean`. Anything else throws.
 */
export function parseDrillArgs(args: readonly string[], at: string = shopNow()): DrillArgs {
  const { values } = parseArgs({
    args: [...args],
    options: {
      step: { type: "string" },
      hold: { type: "boolean" },
      "no-hold": { type: "boolean" },
      night: { type: "string" },
      stuck: { type: "string" },
      clean: { type: "boolean" },
    },
    strict: true,
    allowPositionals: false,
  });
  const step = requireStep(values.step ?? DEFAULT_DRILL_STEP);
  return {
    step,
    night: requireNight(values.night ?? at.slice(0, 10)),
    stuckOrders: values.stuck === undefined ? DEFAULT_STUCK_ORDERS : requirePositiveInteger("--stuck", Number(values.stuck)),
    clean: values.clean ?? false,
    hold: chooseHold(step, values.hold, values["no-hold"]),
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

/**
 * classifyWait for a crew held at the start of the step: it is inside only once
 * it printed the hold's marker, so the kill is sure to land before any of the
 * step's work. Until then the wait goes on.
 */
export function classifyHeldWait(
  records: readonly Pick<NightLogRecord, "event">[],
  step: NightStepId,
  crewExited: boolean,
  markerSeen: boolean,
): WaitStatus | undefined {
  const status = classifyWait(records, step, crewExited);
  return status === "inside" && !markerSeen ? undefined : status;
}

// ---------------------------------------------------------------------------
// Setup: outages until enough orders are stuck

/** An outage of the drill's setup that left no stuck order, so another one followed it. */
export type EscapedOutage = {
  outage: number;
  point: CrashPointName;
  planHash: string;
  /** Null when the outage found no order. */
  orderId: string | null;
  status: OrderStatus | null;
  outcome: OrderOutcome | null;
  /** The worker's own reason for ending before the kill, else why the outage failed. */
  reason: string | null;
  /**
   * How many orders the outage tried: more than one when another legacy worker
   * took each order first (chaos/outage.ts); 0 when it found none. The fields
   * above describe the last.
   */
  attempts: number;
};

/** One try at a stuck order: cause outage `plan` on the oldest PENDING order. */
export type OutageTry = (plan: OutagePlan) => Promise<OutageResult>;

/** The orders the outages left stuck, and every outage that escaped on the way. */
export type StuckSetup = { stuck: StuckOrder[]; escaped: EscapedOutage[] };

/** The outage's stuck order, or undefined when it left none. */
export function stuckOrderOf(result: OutageResult): StuckOrder | undefined {
  const order = result.order;
  return order?.outcome === "order_stuck"
    ? { orderId: order.id, point: result.outage.crash.point, planHash: result.planHash }
    : undefined;
}

/** What an outage that left no stuck order did instead. */
export function escapedOutageOf(result: OutageResult): EscapedOutage {
  const order = result.order;
  return {
    outage: result.outage.index,
    point: result.outage.crash.point,
    planHash: result.planHash,
    orderId: order?.id ?? null,
    status: order?.status ?? null,
    outcome: order?.outcome ?? null,
    reason: order?.reason ?? result.error ?? null,
    attempts: result.attempts,
  };
}

/**
 * `outage 2 escaped: order ord_13_000003 ended FAILED before after-shipment: fetch failed`;
 * `outage 2 escaped after trying 3 orders: ...` when it tried more than one, its last order coming after.
 */
export function escapeText(escaped: EscapedOutage): string {
  const tried = escaped.attempts > 1 ? ` after trying ${escaped.attempts} orders` : "";
  const head = `outage ${escaped.outage} escaped${tried}`;
  const why = escaped.reason === null ? "" : `: ${escaped.reason}`;
  const { orderId, status, point } = escaped;
  if (orderId === null) {
    return `${head}: it found no order to kill a worker on${why}`;
  }
  if (escaped.outcome === "double_picked") {
    return `${head}: two legacy workers ran order ${orderId}, which ended ${status ?? "gone"}${why}`;
  }
  if (status === "DONE" || status === "FAILED") {
    return `${head}: order ${orderId} ended ${status} before ${point}${why}`;
  }
  return `${head}: order ${orderId} is ${status ?? "gone"}, not stuck, after ${point}${why}`;
}

/**
 * The outages for stuck order number `slot`, from outage number `first` on:
 * one at the slot's crash point, and up to `retries` more at the same point
 * while each leaves no stuck order.
 */
async function outagesForSlot(
  slot: number,
  first: number,
  tryOutage: OutageTry,
  retries: number,
): Promise<{ stuck?: StuckOrder; escaped: EscapedOutage[] }> {
  const escaped: EscapedOutage[] = [];
  while (escaped.length <= retries) {
    const result = await tryOutage(drillOutage(first + escaped.length, slot));
    const stuck = stuckOrderOf(result);
    if (stuck !== undefined) {
      return { stuck, escaped };
    }
    escaped.push(escapedOutageOf(result));
  }
  return { escaped };
}

/**
 * Cause outages until `count` orders are stuck. Each stuck order gets an
 * outage at its crash point (DRILL_POINTS in turn), and up to `retries` more at
 * the same point while one leaves no stuck order, its worker having ended
 * before the kill. Every outage gets its own number and plan. Throws only when
 * every try for one order escaped.
 */
export async function causeStuckOrders(count: number, tryOutage: OutageTry, retries: number = OUTAGE_RETRIES): Promise<StuckSetup> {
  const setup: StuckSetup = { stuck: [], escaped: [] };
  let next = 0;
  for (let slot = 0; slot < count; slot += 1) {
    const tried = await outagesForSlot(slot, next, tryOutage, retries);
    setup.escaped.push(...tried.escaped);
    next += tried.escaped.length + (tried.stuck === undefined ? 0 : 1);
    if (tried.stuck === undefined) {
      const point = DRILL_POINTS[slot % DRILL_POINTS.length];
      const escapes = tried.escaped.map(escapeText).join("; ");
      throw new Error(`could not leave stuck order ${slot + 1} of ${count}: all ${tried.escaped.length} outages at ${point} escaped (${escapes})`);
    }
    setup.stuck.push(tried.stuck);
  }
  return setup;
}

// ---------------------------------------------------------------------------
// Reads tried again after a connection error

const CONNECTION_CODE_TEXT = /\b(ETIMEDOUT|ECONNREFUSED|ECONNRESET)\b/;
const MAX_CAUSE_DEPTH = 5;

/**
 * The connection error behind `error` (RETRIED_CONNECTION_CODES), looking
 * through its `cause` chain, an AggregateError's `errors` and, last, its
 * message, as fetch's `TypeError: fetch failed` hides it; undefined for any
 * other error.
 */
export function connectionErrorCode(error: unknown, depth = 0): string | undefined {
  if (!isRecord(error) || depth > MAX_CAUSE_DEPTH) {
    return undefined;
  }
  const { code, cause, errors, message } = error;
  if (typeof code === "string" && RETRIED_CONNECTION_CODES.has(code)) {
    return code;
  }
  const inner: unknown[] = [cause, ...(Array.isArray(errors) ? errors : [])];
  for (const candidate of inner) {
    const found = connectionErrorCode(candidate, depth + 1);
    if (found !== undefined) {
      return found;
    }
  }
  return typeof message === "string" ? CONNECTION_CODE_TEXT.exec(message)?.[1] : undefined;
}

/** One retry of a read, as the caller hears of it. */
export type ReadRetryNote = { attempt: number; code: string; error: string; waitMs: number };

export type ReadRetry = {
  /** How many more tries after the first. Default READ_RETRIES. */
  retries?: number;
  /** The first wait; each one after it is twice the one before. Default READ_BACKOFF_MS. */
  backoffMs?: number;
  /** Waits between tries. Default: a real timer. */
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (note: ReadRetryNote) => void;
};

/**
 * Run `read`; when it fails with a connection error (connectionErrorCode), run
 * it again after `backoffMs`, then after twice that, and so on, up to `retries`
 * more times. For reads only: nothing that writes may run twice. Any other
 * error, and the last connection error, is thrown as it is.
 */
export async function retryRead<T>(read: () => Promise<T>, options: ReadRetry = {}): Promise<T> {
  const retries = options.retries ?? READ_RETRIES;
  const backoffMs = options.backoffMs ?? READ_BACKOFF_MS;
  const sleep = options.sleep ?? ((ms: number) => delay(ms));
  let attempt = 1;
  for (;;) {
    try {
      return await read();
    } catch (error) {
      const code = connectionErrorCode(error);
      if (code === undefined || attempt > retries) {
        throw error;
      }
      const waitMs = backoffMs * 2 ** (attempt - 1);
      options.onRetry?.({ attempt, code, error: errorMessage(error), waitMs });
      await sleep(waitMs);
      attempt += 1;
    }
  }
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
  /** Whether the crew was held at the start of the step when it was killed. */
  held: boolean;
  /** AFTERLIFE_TZ: the zone the log's clock is shown in. */
  timeZone: string;
  stuck: StuckOrder[];
  /** The setup's outages that left no stuck order, each followed by another. */
  escaped: EscapedOutage[];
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

/** How the kill was timed: at the hold, before any of the step's work, or as soon as the step was seen at work. */
export function holdNote(step: NightStepId, held: boolean): string {
  return held
    ? `the crew was held at the start of ${step}, so the kill lands inside it; the step had done none of its work`
    : `the crew was not held: the kill came as soon as ${step}'s started line was in the log, with the step at work`;
}

function resumeLines(report: DrillReport): string[] {
  const resume = report.afterKill.filter((record) => record.event === "night_resumed");
  return resume.length === 0 ? ["(none: the restarted crew wrote no resume line)"] : logLines(resume, report.timeZone);
}

function countTable(report: DrillReport): string[] {
  const header = `${"step".padEnd(10)}${"started".padStart(8)}${"finished".padStart(10)}${"checkpoints".padStart(13)}`;
  const rows = NIGHT_STEPS.map((step) => {
    const count = report.counts[step];
    const killed = report.held ? "held at its start and killed there" : "killed inside it";
    const note = step === report.step ? `   <- ${killed}, so it ran again` : "";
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

/** The setup's escaped outages, when there were any. */
function escapedSection(escaped: readonly EscapedOutage[]): string[] {
  return escaped.length === 0
    ? []
    : section("Outages that escaped during setup, each followed by another at the same crash point:", escaped.map(escapeText));
}

/** The drill's findings, as the judge reads them. */
export function renderDrillReport(report: DrillReport): string {
  const lines = [
    ...escapedSection(report.escaped),
    ...section("Before the kill, the end of runs/night-shift.log:", [
      ...logLines(report.beforeKill.slice(-CONTEXT_LINES), report.timeZone),
      killLine(report),
      `    ${holdNote(report.step, report.held)}`,
    ]),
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
 * every worker the outages killed is known to be dead. With `holdIn`, the crew
 * holds at the start of that step (AFTERLIFE_NIGHT_HOLD_IN): only on its first
 * run, never on the restart.
 */
export function drillCrewEnv(env: Env, shop: { dbPath: string; urls: ServiceUrls }, holdIn?: NightStepId): Env {
  return {
    ...drillBaseEnv(env),
    ...shopEnv({ services: shop.urls, dbPath: shop.dbPath }),
    [LIVE_ENV]: "0",
    [STUCK_AFTER_ENV]: "0",
    ...(holdIn === undefined ? {} : { [NIGHT_HOLD_ENV]: holdIn }),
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

export type DrillOptions = Omit<DrillArgs, "hold"> & {
  /** Whether the crew is held at the start of the step and killed there. Default: holdByDefault. */
  hold?: boolean;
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
  hold: boolean;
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
    hold: options.hold ?? holdByDefault(options.step),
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

/**
 * The drill's outage number `index`, for stuck order number `slot` (by default
 * the same): a kill at the slot's crash point, the next of DRILL_POINTS, and
 * nothing else. Each outage number has its own seed, so an outage that follows
 * an escaped one at the same point has a plan of its own.
 */
export function drillOutage(index: number, slot: number = index): OutagePlan {
  return {
    index,
    waitMs: 0,
    crash: { jobId: OUTAGE_JOB_ID, point: DRILL_POINTS[slot % DRILL_POINTS.length], seed: outageSeed(DRILL_SEED, index) },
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

/** The outage generator's log lines: to the drill's log, and its outage lines (CHAOS_EVENTS) to the clone's night log, with role chaos. */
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
 * Leave `stuckOrders` orders stuck the way a night does: let chaos/outage.ts
 * start a real legacy worker on the oldest PENDING order (placing one when
 * there is none) and SIGKILL it mid-job. An outage whose order escaped is
 * followed by another at the same crash point (causeStuckOrders); an order it
 * left PENDING is the next one's. Throws only when every try escaped.
 */
async function leaveStuckOrders(ctx: DrillContext, urls: ServiceUrls): Promise<StuckSetup> {
  ensureParentDir(ctx.dbPath);
  const db = openShopDb(ctx.dbPath);
  const next = orderStream(DRILL_SEED);
  const log = outageLogger(ctx);
  const tryOutage: OutageTry = async (plan) => {
    if (listOrdersByStatus(db, "PENDING").length === 0) {
      placeNextOrder(db, next);
    }
    return await causeOutage(plan, {
      services: urls,
      dbPath: ctx.dbPath,
      tagCharges: true,
      normalSearchLagMs: DEFAULT_SEARCH_LAG_MS,
      reachTimeoutMs: ctx.timeouts.reachMs,
      settleMs: 0,
      log,
      crash: cloneCrash(ctx.dir),
    });
  };
  try {
    return await causeStuckOrders(ctx.stuckOrders, tryOutage);
  } finally {
    db.close();
  }
}

/** The crew's process, and whether it has printed the marker of a hold at the start of `holdIn`. */
type Crew = { running: RunningChild; held: () => boolean };

/** Start crew/run-night.ts in the clone; with `holdIn`, held at the start of that step. */
function startCrew(ctx: DrillContext, urls: ServiceUrls, holdIn?: NightStepId): Crew {
  let held = false;
  const running = launchChild(ctx, {
    name: "crew",
    label: "the crew",
    args: [join(ctx.dir, "crew", "run-night.ts"), "--night", ctx.night],
    env: drillCrewEnv(ctx.env, { dbPath: ctx.dbPath, urls }, holdIn),
    cwd: ctx.dir,
    onLine: (line) => {
      if (holdIn !== undefined && parseNightHold(line)?.nightHold === holdIn) {
        held = true;
      }
    },
  });
  return { running, held: () => held };
}

/**
 * Read the night's log every POLL_MS until the crew is inside the step (and,
 * when it is held, has printed the hold's marker), or the wait is over some
 * other way.
 */
async function waitUntilInside(ctx: DrillContext, crew: Crew): Promise<WaitStatus | "timeout"> {
  const giveUpAt = Date.now() + ctx.timeouts.stepMs;
  while (Date.now() < giveUpAt) {
    const records = readNightRecords(ctx.jsonPath, ctx.night);
    const exited = hasExited(crew.running);
    const status = ctx.hold
      ? classifyHeldWait(records, ctx.step, exited, crew.held())
      : classifyWait(records, ctx.step, exited);
    if (status !== undefined) {
      return status;
    }
    await delay(POLL_MS);
  }
  return "timeout";
}

const MISSED: Readonly<Record<Exclude<WaitStatus, "inside"> | "timeout", (ctx: DrillContext) => string>> = {
  ended: (ctx) =>
    `${ctx.step} started and finished between two looks at the log, so it could not be killed inside; run the drill again with --hold, which holds the crew at the start of ${ctx.step}`,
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

/**
 * Every invariant on each order the drill left stuck, read from the clone's
 * shop and the services. These are reads, so each is tried again after a
 * connection error (retryRead).
 */
async function checkOrders(ctx: DrillContext, urls: ServiceUrls, stuck: readonly StuckOrder[]): Promise<OrderCheck[]> {
  const db = openShopDb(ctx.dbPath);
  try {
    const clients = createServiceClients(urls);
    const checks: OrderCheck[] = [];
    for (const order of stuck) {
      const onRetry = (note: ReadRetryNote): void => {
        const { attempt, code, error, waitMs } = note;
        ctx.log({ service: DRILL_NAME, event: "read_retried", order_id: order.orderId, attempt, code, error, wait_ms: waitMs });
      };
      const snapshot = await retryRead(() => takeSnapshot(order.orderId, db, clients), { onRetry });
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

/** What setup did: the stuck orders, and every outage that escaped on the way. */
export function setupLines(setup: StuckSetup): string {
  const stuck = setup.stuck.map(
    (order) => `  ${order.orderId}: its legacy worker was SIGKILLed at ${order.point} (plan ${order.planHash.slice(0, 12)})`,
  );
  const lines = [`Left ${setup.stuck.length} stuck orders the honest way, each by a real outage (chaos/outage.ts):`, ...stuck];
  if (setup.escaped.length > 0) {
    lines.push(
      `${setup.escaped.length} ${setup.escaped.length === 1 ? "outage" : "outages"} escaped, each followed by another at the same crash point:`,
      ...setup.escaped.map((escaped) => `  ${escapeText(escaped)}`),
    );
  }
  return `${lines.join("\n")}\n`;
}

/** The line that says the night started and what the drill waits for. */
function crewStartedLine(ctx: DrillContext, pid: number | undefined): string {
  const how = ctx.hold ? ", to hold it at its start" : "";
  return `Started a keyless night (${ctx.night}) with crew/run-night.ts, pid ${pid ?? "unknown"}; waiting until it is inside ${stepLabel(ctx.step)}${how}...\n`;
}

/** Everything after the clone is made: the services, the outages, the night, the kill, the restart and the proof. */
async function drillIn(ctx: DrillContext, clone: ThrowawayClone): Promise<DrillReport> {
  const urls = await startDrillServices(ctx);
  ctx.print(`The services are up: ${SERVICE_NAMES.map((name) => `${name} ${urls[name]}`).join(", ")}\n`);
  const setup = await leaveStuckOrders(ctx, urls);
  const { stuck } = setup;
  ctx.print(setupLines(setup));
  const first = startCrew(ctx, urls, ctx.hold ? ctx.step : undefined);
  ctx.print(crewStartedLine(ctx, first.running.pid));
  const status = await waitUntilInside(ctx, first);
  if (status !== "inside") {
    throw new Error(MISSED[status](ctx));
  }
  const kill = await pullThePlug(ctx, first.running);
  ctx.print(`Pulled the plug: SIGKILL to the crew's process tree (pid ${kill.pid ?? "unknown"}); ${holdNote(ctx.step, ctx.hold)}.\n`);
  const second = startCrew(ctx, urls).running;
  ctx.print(`Started the crew again, pid ${second.pid ?? "unknown"}, with no hold; waiting for the night to finish...\n`);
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
    held: ctx.hold,
    timeZone: ctx.timeZone,
    stuck,
    escaped: setup.escaped,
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
