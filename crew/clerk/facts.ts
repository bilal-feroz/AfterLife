// The Night Clerk's facts: everything the Morning Report may say about one
// night, as plain data, read from the files the crew left behind and from
// nothing else:
//
// - the Coroner's manifest, `morning/manifest-<night>.json`;
// - the crash matrix, `morning/matrix-<night>.json`, else `morning/matrix-latest.json`;
// - the Resurrector's summary, `morning/resurrect-<night>.json`;
// - the sweep-and-resurrect cycles of the shift, one per line of
//   `morning/resurrect-cycles-<night>.jsonl` (none when nothing ran them);
// - the Gatekeeper's records, `.afterlife/gate/<night>-<pr>.json`;
// - the night's lines of `runs/night-shift.jsonl`: those that name the night,
//   and those that name none whose time falls in the night's window
//   (crew/night-window.ts: `[NIGHT_AT on the day before, NIGHT_AT on the night)`).
//
// From those files alone the facts also say which stuck orders no sweep has
// judged yet (`unswept`): every order an `order_stuck` line of the night names
// that the crew has no word on. A word is an order brought back, left alone,
// failed or dead-lettered by the night's resurrect step or any cycle, an order
// in Purgatory or a cycle's Purgatory, or an order the night's manifest lists.
//
// In the crash matrix a red cell is one that ran and broke an invariant. A cell
// that could not run (its row has an `error`) is not red: the Autopsy lists it
// apart, with its error. The red cells after, from the Gatekeeper's re-runs,
// are counted as the Gatekeeper counts them.
//
// A file that is missing or unreadable is listed as such in `sources` and in
// `wentWrong`, and the section that needed it is null, so the report says what
// it does not know instead of guessing. Nothing is ever invented. The facts
// stay the same whatever the report looks like: renderers only format them.
// Only gatherFacts and its loaders read files; everything else here is pure.

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { MatrixRow } from "../../chaos/matrix.ts";
import { errorMessage, isNonNegativeInteger } from "../../services/kit/http.ts";
import { requireNight, type Manifest, type ManifestEntry } from "../coroner/manifest.ts";
import { isCoronerClass, type CoronerClass } from "../coroner/rules.ts";
import type { GateRecord, GateRound, GateStatus, RoundFindings } from "../gatekeeper/gate.ts";
import { CREW_STATE_DIR } from "../surgeon/git.ts";
import { DEFAULT_NIGHT_AT_MS, nightAtMsFromEnv, nightOfTime } from "../night-window.ts";
import { isObject } from "../surgeon/support.ts";
import { compareText, plural, roundUsd, shortPath } from "./text.ts";

/** The night's log, in `runs/`. */
export const EVENTS_FILE = "night-shift.jsonl";
/** The crash matrix the Chaos Lab writes when it names no night. */
export const LATEST_MATRIX_FILE = "matrix-latest.json";
/** Event names (see eventKey) that mean an outage began. */
export const OUTAGE_EVENTS: ReadonlySet<string> = new Set(["outage_started"]);
/** Event names (see eventKey) that mean a worker died. */
export const WORKER_DEATH_EVENTS: ReadonlySet<string> = new Set(["worker_killed", "worker_died"]);
/** An outage's lines (see eventKey) that say it killed a legacy worker mid-job. */
export const OUTAGE_KILLED_EVENTS: ReadonlySet<string> = new Set(["worker_killed", "order_stuck", "double_picked"]);
/** An outage's lines that say it missed: its worker finished, or left the order, before the kill. */
export const OUTAGE_MISSED_EVENTS: ReadonlySet<string> = new Set(["crash_point_not_reached", "order_escaped"]);
/** An outage's lines that say it failed. */
export const OUTAGE_FAILED_EVENTS: ReadonlySet<string> = new Set(["outage_failed"]);
/**
 * The line an outage writes when it tries another order because another legacy
 * worker took the last one first. It opens no new outage, and says nothing of
 * how the outage ends: the lines after it do.
 */
export const OUTAGE_RETRY_EVENT = "outage_retried";
/** The line night-shift writes when one of its children dies; "What went wrong" lists them by child and cause. */
export const CHILD_DEATH_EVENT = "child_died";
/** The line night-shift writes when it starts a child again; its death already says what went wrong. */
export const CHILD_RESTART_EVENT = "child_restarted";
/** The line the outage generator writes when two legacy workers ran one order. */
export const DOUBLE_PICKED_EVENT = "double_picked";
/** The line the outage generator writes when its kill left an order stuck in PROCESSING. */
export const ORDER_STUCK_EVENT = "order_stuck";
/** The night's own sweep (step 1) when it finished; it carries the Coroner's threshold as `stuckAfterMs`. */
export const SWEEP_FINISHED_EVENT = "sweep_finished";
/** The night's own sweep when it started. */
export const SWEEP_STARTED_EVENT = "sweep_started";
/** The sweep-and-resurrect cycles of a night, in `morning/`. */
export function cyclesFileName(night: string): string {
  return `resurrect-cycles-${night}.jsonl`;
}
/** A word of an event name that means something failed, timed out, was retried or restarted. */
const TROUBLE_WORDS: ReadonlySet<string> = new Set([
  "fail",
  "fails",
  "failed",
  "failure",
  "error",
  "errors",
  "timeout",
  "timed",
  "retry",
  "retries",
  "retried",
  "retrying",
  "restart",
  "restarts",
  "restarted",
  "restarting",
  "resume",
  "resumed",
  "resuming",
  "unavailable",
  "unreachable",
  "rejected",
  "stale",
  "dead",
  "lost",
  "aborted",
]);
const TROUBLE_PHRASES: readonly string[] = ["not_reached"];
/** A word of an event name that means the crew picked a night up again: its step is where it picked up. */
const RESUME_WORDS: ReadonlySet<string> = new Set([
  "resume",
  "resumed",
  "resuming",
  "restart",
  "restarts",
  "restarted",
  "restarting",
]);
/** The fields of a log line that say what happened, in the order they are read. */
export const DETAIL_FIELDS: readonly string[] = ["error", "reason", "message", "detail"];
/** The fields of a log line that name its step, in the order they are read. */
export const STEP_FIELDS: readonly string[] = ["fromStep", "from_step", "step", "stepId", "step_id"];
/** The fields of a log line that say how many steps there are. */
export const STEP_TOTAL_FIELDS: readonly string[] = ["of", "totalSteps", "total_steps", "steps"];
const MENTIONS_STEP = /\bstep\b/i;
/** The Gatekeeper logs every Tirion run it pays for; its records already bill them. */
const GATE_TIRION_EVENT = "tirion_finished";
/** The fields of a log line that name its cost for people, in the order they are read. */
export const COST_LABEL_FIELDS: readonly string[] = ["costLabel", "cost_label"];
/** The field of the Surgeon's log line that holds its triage: what it decided about every job of the matrix. */
export const TRIAGE_FIELD = "triage";
/** How the bill names the crew, by role (see eventKey). Any other role is named as it is. */
const CREW_NAMES: Readonly<Record<string, string>> = {
  coroner: "the Coroner",
  resurrector: "the Resurrector",
  chaos_lab: "the Chaos Lab",
  surgeon: "the Surgeon",
  gatekeeper: "the Gatekeeper",
  night_clerk: "the Night Clerk",
  clerk: "the Night Clerk",
  night_shift: "the night shift",
};

/** How a night ran: with local stand-ins for Tirion, SonarQube Cloud and GitHub, or with the real ones. */
export const NIGHT_MODES = ["keyless", "live"] as const;

export type NightMode = (typeof NIGHT_MODES)[number];
/** Tirion's outcome when a run finished its work. */
const TIRION_COMPLETED = "completed";

export const SOURCES = ["manifest", "matrix", "resurrection", "gate", "events"] as const;

export type SourceName = (typeof SOURCES)[number];

/** Who leaves each source behind, as the report names them. */
export const SOURCE_AUTHORS: Readonly<Record<SourceName, string>> = {
  manifest: "coroner",
  matrix: "chaos-lab",
  resurrection: "resurrector",
  gate: "gatekeeper",
  events: "night-shift",
};

/** A file the facts were read from, or looked for. */
export type SourceFile = {
  source: SourceName;
  path: string;
  status: "read" | "missing" | "unreadable";
  /** Why the file is missing or unreadable. */
  reason?: string;
};

/** Where the crew leaves its files. */
export type FactDirs = { morning: string; gate: string; runs: string };

/** One line of the night's log: who, what and when, and every other field it carried. */
export type NightEvent = { at: string; role: string; event: string; detail: Record<string, unknown> };

/** What the night's outages did, each counted once, by what its log lines say. */
export type OutageOutcomes = {
  /** It killed a legacy worker mid-job. */
  killed: number;
  /** The worker finished, or left the order, before the kill. */
  missed: number;
  /** It failed before it could kill anything. */
  failed: number;
  /** The log says nothing of how it ended. */
  unknown: number;
};

/** What the outages that killed a worker left of their orders, by the log's `order_stuck` and `double_picked` lines. */
export type KilledOrders = {
  /** `order_stuck` lines: the kill left the order stuck in PROCESSING. */
  stuck: number;
  /** `double_picked` lines: a second legacy worker finished the order. */
  doublePicked: number;
};

/** When the night began and ended, by its log, and what it cost the shop. Null where the log could not be read. */
export type TimeOfDeath = {
  startedAt: string | null;
  endedAt: string | null;
  outages: number | null;
  workersDied: number | null;
  /** The outages by outcome; absent without a log. */
  outcomes?: OutageOutcomes;
  /** What the killed outages left of their orders; absent without a log, or when it has neither line (older logs). */
  killedOrders?: KilledOrders;
};

/**
 * The orders behind a Resurrector summary's counts, by id, each listed once.
 * An order brought back is not also listed as left alone.
 */
export type ResurrectionOrders = {
  resurrected: string[];
  skipped: string[];
  failed: string[];
  deadLettered: string[];
};

/** The Resurrector's summary of the night, as it writes it to `morning/resurrect-<night>.json`. */
export type ResurrectionFacts = {
  resurrected: number;
  /** Orders brought back, by the Coroner's class. */
  byClass: Record<string, number>;
  /** Orders left alone, as the manifest ordered. */
  skipped: number;
  /** Orders whose recovery failed. */
  failed: number;
  /** Orders whose recovery job landed on the dead-letter list. */
  deadLettered: number;
  /** Duplicate charges avoided, in cents. */
  moneyProtectedCents: number;
  /**
   * The orders behind the counts, so the counts of several runs add up without
   * counting one order twice. Absent from a summary written before they were recorded.
   */
  orders?: ResurrectionOrders;
};

/**
 * What the Resurrector did for the night: the night's own resurrect step and
 * every sweep-and-resurrect cycle of the shift together (combineResurrections:
 * orders brought back and money protected add up, and an order left alone,
 * failed or dead-lettered by several of them counts once). `parts` holds each
 * on its own, and is there only when a cycle ran.
 */
export type ResurrectionTotals = ResurrectionFacts & {
  parts?: {
    /** The night's own resurrect step; null when its summary is missing or unreadable. */
    ownSweep: ResurrectionFacts | null;
    /** Every cycle of the shift, added up. */
    cycles: ResurrectionFacts;
    /** How many cycles ran. */
    cycleCount: number;
  };
};

export type PurgatoryClass = Extract<CoronerClass, "QUARANTINE" | "RECONCILE">;

/** An order a human must look at. */
export type PurgatoryOrder = {
  orderId: string;
  class: PurgatoryClass;
  /** The rule reason that decided the class. */
  evidence: string;
  /** What a human should check. */
  check: string;
};

/** One sweep-and-resurrect cycle of the shift: one line of `morning/resurrect-cycles-<night>.jsonl`. */
export type CycleRecord = ResurrectionFacts & {
  /** When the cycle finished, ISO. */
  at: string;
  /** The orders its sweep left for a person (QUARANTINE and RECONCILE). */
  purgatory: PurgatoryOrder[];
};

/** The cycles of a night, as read from their file. */
export type CycleLog = { path: string; records: CycleRecord[]; unreadableLines: number };

export type SurgeryStatus = GateStatus | "in-progress";

/** One pull request the Gatekeeper judged. */
export type SurgeryFacts = {
  pr: number;
  job: string;
  branch: string;
  /** Quality gate rounds played. */
  rounds: number;
  status: SurgeryStatus;
  reason: string | null;
  /** The quality gate of the last round SonarQube judged. */
  qualityGate: string | null;
  /** What CI said about that round's commit, such as `CI failed (test: 1 failing test)`; null when it was not read. */
  ci: string | null;
  /** SonarQube rules with new issues in an earlier round and none in the last one judged. */
  rulesFixed: string[];
};

export type CellRef = { job: string; point: string };

/** A crash cell that could not run, and why, as its row's `error` says. */
export type NotRunCell = { point: string; error: string };

/** The Surgeon's verdict on one job of the crash matrix, as its log line carries it under `triage`. */
export type TriageEntry = { job: string; red: number; operated: boolean; reason: string };

/** One job of the crash matrix: how red it was, whether the Surgeon operated, and how its branch fared. */
export type JobAutopsy = {
  job: string;
  cells: number;
  /** Its cells that ran and broke an invariant. A cell that could not run is not red. */
  redBefore: number;
  /** The crash points it was red at, in the matrix's order. */
  redPoints: string[];
  /** Its cells that could not run, with their error, in the matrix's order; absent when every cell ran. */
  couldNotRun?: NotRunCell[];
  /** How many of its cells ran; there only with `couldNotRun`. */
  cellsRan?: number;
  /** Whether the Surgeon operated on it: a pull request in the Gatekeeper's records, or the Surgeon's triage, says so. */
  operated: boolean;
  /** Red cells of the Gatekeeper's last judged re-run of its pull request, on its branch; null when none was judged. */
  redAfter: number | null;
  /** Why the Surgeon left it alone, as the night's log says; null for a job it operated on, or when the log does not say. */
  reason: string | null;
};

export type AutopsyFacts = {
  /** The matrix file read. */
  file: string;
  /** Whether it is matrix-latest.json, as tonight's matrix was missing. */
  latest: boolean;
  cells: number;
  /** The cells that ran and broke an invariant. */
  redBefore: CellRef[];
  /** The cells that could not run, with their error; absent when every cell ran. They are not red. */
  couldNotRun?: (CellRef & { error: string })[];
  /** Red cells of the Gatekeeper's last judged re-run of each pull request; null when it re-ran none. */
  redAfter: CellRef[] | null;
  /**
   * Each job of the matrix, in the matrix's order. The Gatekeeper re-runs only
   * an operated job's cells, on its branch, so the after picture is per job.
   */
  jobs: JobAutopsy[];
  duplicateChargeCents: number;
  duplicateShipments: number;
};

/** Something that failed, timed out, was retried or could not be read. */
export type Problem = {
  source: SourceName;
  /** When, if the source says. */
  at: string | null;
  /** Which crew member or role it concerns. */
  who: string;
  what: string;
  /**
   * For one line that stands for several events, such as every death of one
   * child from one cause: what happened (`died`), how often, and when it last
   * did. `at` is the first time.
   */
  repeated?: { verb: string; count: number; lastAt: string };
};

export type CostLine = { what: string; usd: number };

/** Model cost, in dollars, rounded to the micro-dollar; renderers show it to the cent. */
export type Bill = { lines: CostLine[]; totalUsd: number };

/** An order an outage left stuck that no sweep has judged yet: the crew has no word on it. */
export type UnsweptOrder = {
  orderId: string;
  /** When its `order_stuck` line was written, ISO. */
  stuckAt: string;
  /** The crash point its legacy worker was killed at, when the line carries one. */
  point?: string;
  /** Whole minutes from `stuckAt` to the night's sweep; absent without a sweep line, or when it got stuck after the sweep. */
  minutesBeforeSweep?: number;
};

/** The night's own sweep, as its log lines say. */
export type NightSweep = {
  /** When it ran: its last `sweep_finished` line, else its last `sweep_started` line. */
  at: string;
  /** The Coroner's threshold, when the `sweep_finished` line carries `stuckAfterMs`; older nights' lines do not. */
  stuckAfterMs?: number;
  /** `stuckAfterMs` in minutes, to two decimals, as the report says it. */
  stuckAfterMinutes?: number;
};

export type NightFacts = {
  night: string;
  /** How the night ran, as its log says; null when the log does not say. */
  mode: NightMode | null;
  sources: SourceFile[];
  timeOfDeath: TimeOfDeath;
  /** Null when neither the night's own summary nor any cycle could be read. */
  resurrection: ResurrectionTotals | null;
  /** The manifest's orders and those the shift's cycles left; null when the manifest could not be read and no cycle left any. */
  purgatory: PurgatoryOrder[] | null;
  /**
   * Orders the outages left stuck that no sweep has judged yet, in the order
   * they got stuck (unsweptOf). Null when the log could not be read, or when
   * the log names stuck orders but a resurrection summary that did something
   * names no order ids, so nobody can tell which orders it covered.
   */
  unswept: UnsweptOrder[] | null;
  /** The night's own sweep, by its log; null when the log could not be read or has no sweep line. */
  nightSweep: NightSweep | null;
  /** Null when the Gatekeeper's records folder could not be read. */
  surgery: SurgeryFacts[] | null;
  /** Null when no crash matrix could be read. */
  autopsy: AutopsyFacts | null;
  wentWrong: Problem[];
  bill: Bill;
  /** The night's lines of the log, in the order they were written. */
  events: NightEvent[];
};

/** What one source gave: its files, and its content when it could be read. */
export type Loaded<T> = { files: SourceFile[]; value: T | null };

export type MatrixFile = { file: string; latest: boolean; rows: MatrixRow[] };

export type EventLog = { path: string; events: NightEvent[]; unreadableLines: number };

/** What each source gave, before it is reduced to facts. */
export type NightInputs = {
  manifest: Loaded<Manifest>;
  matrix: Loaded<MatrixFile>;
  resurrection: Loaded<ResurrectionFacts>;
  gate: Loaded<GateRecord[]>;
  events: Loaded<EventLog>;
  /** The shift's sweep-and-resurrect cycles; absent, or null, when none ran. Its files count as the Resurrector's. */
  cycles?: Loaded<CycleLog>;
};

/** A check of a file's content: the value, or why it is not what it should be. */
export type Parsed<T> = { ok: true; value: T } | { ok: false; reason: string };

/** Where the crew leaves its files under `root`: `morning/`, `.afterlife/gate/` and `runs/`. */
export function factDirs(root: string = process.cwd()): FactDirs {
  return { morning: join(root, "morning"), gate: join(root, CREW_STATE_DIR, "gate"), runs: join(root, "runs") };
}

// ---------------------------------------------------------------------------
// Checking what the files hold

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function isManifestEntry(value: unknown): value is ManifestEntry {
  return (
    isObject(value) &&
    typeof value.orderId === "string" &&
    isCoronerClass(value.class) &&
    isStringArray(value.reasons) &&
    isObject(value.confirmedSteps) &&
    Object.values(value.confirmedSteps).every(isStringArray) &&
    Array.isArray(value.evidence) &&
    typeof value.explanation === "string"
  );
}

/** `json` as the Recovery Manifest for `night`. */
export function checkManifest(json: unknown, night: string): Parsed<Manifest> {
  if (!isObject(json) || !Array.isArray(json.entries) || !isObject(json.counts) || typeof json.generatedAt !== "string") {
    return { ok: false, reason: "not a Recovery Manifest" };
  }
  if (json.night !== night) {
    return { ok: false, reason: nightMismatch(json.night) };
  }
  if (!json.entries.every(isManifestEntry)) {
    return { ok: false, reason: "has an entry that is not a manifest entry" };
  }
  return { ok: true, value: json as unknown as Manifest };
}

function nightMismatch(named: unknown): string {
  return typeof named === "string" ? `written for the night of ${named}` : "names no night";
}

function isMatrixRow(value: unknown): value is MatrixRow {
  return (
    isObject(value) &&
    typeof value.job === "string" &&
    typeof value.point === "string" &&
    typeof value.ok === "boolean" &&
    typeof value.killed === "boolean" &&
    Array.isArray(value.invariants) &&
    typeof value.duplicateChargeCents === "number" &&
    typeof value.duplicateShipments === "number" &&
    (value.error === undefined || typeof value.error === "string")
  );
}

function matrixRowsOf(json: unknown): unknown {
  if (Array.isArray(json)) {
    return json;
  }
  return isObject(json) ? json.rows : undefined;
}

/** The rows of a crash matrix file: a list of rows, or a matrix report holding them in `rows`. */
export function checkMatrix(json: unknown): Parsed<MatrixRow[]> {
  const rows = matrixRowsOf(json);
  if (!Array.isArray(rows) || !rows.every(isMatrixRow)) {
    return { ok: false, reason: "not crash matrix rows" };
  }
  return { ok: true, value: rows };
}

function classCounts(value: unknown): Record<string, number> | undefined {
  if (!isObject(value)) {
    return undefined;
  }
  const counts: Record<string, number> = {};
  for (const [name, count] of Object.entries(value)) {
    if (!isNonNegativeInteger(count)) {
      return undefined;
    }
    counts[name] = count;
  }
  return counts;
}

function count(record: Record<string, unknown>, field: string): number | undefined {
  const value = record[field];
  return isNonNegativeInteger(value) ? value : undefined;
}

/** A summary's order lists: undefined when it has none, null when they are not four lists of ids. */
function ordersOf(json: Record<string, unknown>): ResurrectionOrders | undefined | null {
  const orders = json.orders;
  if (orders === undefined) {
    return undefined;
  }
  if (!isObject(orders)) {
    return null;
  }
  const { resurrected, skipped, failed, deadLettered } = orders;
  return isStringArray(resurrected) && isStringArray(skipped) && isStringArray(failed) && isStringArray(deadLettered)
    ? { resurrected, skipped, failed, deadLettered }
    : null;
}

/** `json` as the Resurrector's summary, keeping only the fields the report reads. */
export function checkResurrection(json: unknown): Parsed<ResurrectionFacts> {
  const notSummary: Parsed<ResurrectionFacts> = { ok: false, reason: "not a Resurrector summary" };
  if (!isObject(json)) {
    return notSummary;
  }
  const byClass = classCounts(json.byClass);
  const resurrected = count(json, "resurrected");
  const skipped = count(json, "skipped");
  const failed = count(json, "failed");
  const deadLettered = count(json, "deadLettered");
  const moneyProtectedCents = count(json, "moneyProtectedCents");
  const orders = ordersOf(json);
  if (
    byClass === undefined ||
    resurrected === undefined ||
    skipped === undefined ||
    failed === undefined ||
    deadLettered === undefined ||
    moneyProtectedCents === undefined ||
    orders === null
  ) {
    return notSummary;
  }
  const value: ResurrectionFacts = { resurrected, byClass, skipped, failed, deadLettered, moneyProtectedCents };
  return { ok: true, value: orders === undefined ? value : { ...value, orders } };
}

function isPurgatoryOrder(value: unknown): value is PurgatoryOrder {
  return (
    isObject(value) &&
    typeof value.orderId === "string" &&
    (value.class === "QUARANTINE" || value.class === "RECONCILE") &&
    typeof value.evidence === "string" &&
    typeof value.check === "string"
  );
}

/** `json` as one cycle's record: a Resurrector summary with its time and the orders it left for a person. */
export function checkCycleRecord(json: unknown): Parsed<CycleRecord> {
  const summary = checkResurrection(json);
  const at: unknown = isObject(json) ? json.at : undefined;
  if (!summary.ok || typeof at !== "string") {
    return { ok: false, reason: "not a sweep cycle's record" };
  }
  const purgatory: unknown = isObject(json) ? (json.purgatory ?? []) : [];
  if (!Array.isArray(purgatory) || !purgatory.every(isPurgatoryOrder)) {
    return { ok: false, reason: "a sweep cycle's record whose purgatory is not a list of orders" };
  }
  const waiting: PurgatoryOrder[] = purgatory.map((order: PurgatoryOrder) => ({
    orderId: order.orderId,
    class: order.class,
    evidence: order.evidence,
    check: order.check,
  }));
  return { ok: true, value: { ...summary.value, at, purgatory: waiting } };
}

/** The cycles in the text of `resurrect-cycles-<night>.jsonl`, and how many of its lines could not be read. */
export function parseCycleLog(path: string, text: string): CycleLog {
  const records: CycleRecord[] = [];
  let unreadableLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    const json = parseJson(line);
    const record = json.ok ? checkCycleRecord(json.value) : json;
    if (record.ok) {
      records.push(record.value);
    } else {
      unreadableLines += 1;
    }
  }
  return { path, records, unreadableLines };
}

function isCell(value: unknown): boolean {
  return isObject(value) && typeof value.job === "string" && typeof value.point === "string";
}

/** What CI said, as a round records it; absent in a record written before the Gatekeeper read CI. */
function isCiReport(value: unknown): boolean {
  return value === undefined || (isObject(value) && typeof value.status === "string" && typeof value.summary === "string");
}

function isFindings(value: unknown): boolean {
  if (!isObject(value) || !isObject(value.qualityGate) || typeof value.qualityGate.status !== "string") {
    return false;
  }
  const { issues, redCells } = value;
  return (
    Array.isArray(issues) &&
    issues.every((issue) => isObject(issue) && typeof issue.rule === "string") &&
    Array.isArray(redCells) &&
    redCells.every(isCell) &&
    isCiReport(value.ci)
  );
}

function isTirionResult(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.costUsd === "number" &&
    isObject(value.outcome) &&
    typeof value.outcome.status === "string"
  );
}

function isFix(value: unknown): boolean {
  return (
    isObject(value) &&
    (value.tirion === undefined || isTirionResult(value.tirion)) &&
    (value.attempts === undefined || typeof value.attempts === "number")
  );
}

function isRound(value: unknown): boolean {
  return (
    isObject(value) &&
    typeof value.round === "number" &&
    (value.findings === undefined || isFindings(value.findings)) &&
    (value.fix === undefined || isFix(value.fix))
  );
}

function isOutcome(value: unknown): boolean {
  return isObject(value) && typeof value.status === "string" && typeof value.reason === "string";
}

/** `json` as the Gatekeeper's record of one pull request on `night`. */
export function checkGateRecord(json: unknown, night: string): Parsed<GateRecord> {
  if (
    !isObject(json) ||
    typeof json.pr !== "number" ||
    typeof json.job !== "string" ||
    typeof json.branch !== "string" ||
    !Array.isArray(json.rounds) ||
    !json.rounds.every(isRound) ||
    (json.outcome !== undefined && !isOutcome(json.outcome))
  ) {
    return { ok: false, reason: "not a Gatekeeper record" };
  }
  if (json.night !== night) {
    return { ok: false, reason: nightMismatch(json.night) };
  }
  return { ok: true, value: json as unknown as GateRecord };
}

/** Whether `name` is a Gatekeeper record of `night`: `<night>-<pr>.json`. */
export function isGateRecordName(name: string, night: string): boolean {
  return name.startsWith(`${night}-`) && /^\d+\.json$/.test(name.slice(night.length + 1));
}

// ---------------------------------------------------------------------------
// The night's log

/** An event name as lower-case words joined by `_`: `Outage-Started` is `outage_started`. */
export function eventKey(name: string): string {
  return name
    .toLowerCase()
    .split(/[^a-z\d]+/)
    .filter((word) => word !== "")
    .join("_");
}

/** Whether an event's name says something failed, timed out, was retried or restarted. */
export function isTroubleEvent(name: string): boolean {
  const key = eventKey(name);
  return key.split("_").some((word) => TROUBLE_WORDS.has(word)) || TROUBLE_PHRASES.some((phrase) => key.includes(phrase));
}

/** One line of the log, or undefined when it is not a JSON object with a string `at`, `role` and `event`. */
export function parseEventLine(line: string): NightEvent | undefined {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isObject(json)) {
    return undefined;
  }
  const { at, role, event, ...detail } = json;
  return typeof at === "string" && typeof role === "string" && typeof event === "string"
    ? { at, role, event, detail }
    : undefined;
}

/**
 * A line that names its night in `night` belongs to that night. Any other
 * belongs to the night whose window its time falls in (nightOfTime, with the
 * night window opening at `nightAtMs`, default 02:00 UTC).
 */
export function isOfNight(event: NightEvent, night: string, nightAtMs: number = DEFAULT_NIGHT_AT_MS): boolean {
  const named = event.detail.night;
  return typeof named === "string" ? named === night : nightOfTime(event.at, nightAtMs) === night;
}

/**
 * The lines of `night` in the log at `path`, holding `text`, and how many
 * lines of any night could not be read. `nightAtMs` places the lines that name
 * no night (isOfNight).
 */
export function parseEventLog(path: string, text: string, night: string, nightAtMs: number = DEFAULT_NIGHT_AT_MS): EventLog {
  const events: NightEvent[] = [];
  let unreadableLines = 0;
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") {
      continue;
    }
    const event = parseEventLine(line);
    if (event === undefined) {
      unreadableLines += 1;
    } else if (isOfNight(event, night, nightAtMs)) {
      events.push(event);
    }
  }
  return { path, events, unreadableLines };
}

// ---------------------------------------------------------------------------
// Reading the files

function failedFile(source: SourceName, path: string, error: unknown, missing: string): SourceFile {
  const notFound = isObject(error) && error.code === "ENOENT";
  return notFound
    ? { source, path, status: "missing", reason: missing }
    : { source, path, status: "unreadable", reason: errorMessage(error) };
}

type TextRead = { text: string } | { failed: SourceFile };

async function readSourceText(source: SourceName, path: string): Promise<TextRead> {
  try {
    return { text: await readFile(path, "utf8") };
  } catch (error) {
    return { failed: failedFile(source, path, error, "no such file") };
  }
}

function parseJson(text: string): Parsed<unknown> {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch (error) {
    return { ok: false, reason: `not JSON: ${errorMessage(error)}` };
  }
}

async function loadJson<T>(source: SourceName, path: string, check: (json: unknown) => Parsed<T>): Promise<Loaded<T>> {
  const read = await readSourceText(source, path);
  if ("failed" in read) {
    return { files: [read.failed], value: null };
  }
  const json = parseJson(read.text);
  const parsed = json.ok ? check(json.value) : json;
  if (!parsed.ok) {
    return { files: [{ source, path, status: "unreadable", reason: parsed.reason }], value: null };
  }
  return { files: [{ source, path, status: "read" }], value: parsed.value };
}

function matrixOf(loaded: Loaded<MatrixRow[]>, file: string, latest: boolean): Loaded<MatrixFile> {
  return { files: loaded.files, value: loaded.value === null ? null : { file, latest, rows: loaded.value } };
}

async function loadMatrix(night: string, morning: string): Promise<Loaded<MatrixFile>> {
  const file = `matrix-${night}.json`;
  const tonight = await loadJson("matrix", join(morning, file), checkMatrix);
  if (tonight.files.at(0)?.status !== "missing") {
    return matrixOf(tonight, file, false);
  }
  const latest = await loadJson("matrix", join(morning, LATEST_MATRIX_FILE), checkMatrix);
  if (latest.files.at(0)?.status === "missing") {
    const reason = `no such file, nor ${LATEST_MATRIX_FILE}`;
    return { files: [{ source: "matrix", path: join(morning, file), status: "missing", reason }], value: null };
  }
  return matrixOf(latest, LATEST_MATRIX_FILE, true);
}

async function loadGates(night: string, dir: string): Promise<Loaded<GateRecord[]>> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch (error) {
    return { files: [failedFile("gate", dir, error, "no such folder")], value: null };
  }
  const files: SourceFile[] = [];
  const records: GateRecord[] = [];
  for (const name of names.filter((entry) => isGateRecordName(entry, night)).sort(compareText)) {
    const loaded = await loadJson("gate", join(dir, name), (json) => checkGateRecord(json, night));
    files.push(...loaded.files);
    if (loaded.value !== null) {
      records.push(loaded.value);
    }
  }
  return { files, value: records.sort((a, b) => a.pr - b.pr) };
}

async function loadEvents(night: string, path: string, nightAtMs: number): Promise<Loaded<EventLog>> {
  const read = await readSourceText("events", path);
  if ("failed" in read) {
    return { files: [read.failed], value: null };
  }
  return { files: [{ source: "events", path, status: "read" }], value: parseEventLog(path, read.text, night, nightAtMs) };
}

/** The night's cycles. A missing file is no problem: nothing ran a cycle, as on a night run by hand. */
async function loadCycles(path: string): Promise<Loaded<CycleLog>> {
  const read = await readSourceText("resurrection", path);
  if ("failed" in read) {
    return read.failed.status === "missing" ? { files: [], value: null } : { files: [read.failed], value: null };
  }
  return { files: [{ source: "resurrection", path, status: "read" }], value: parseCycleLog(path, read.text) };
}

/**
 * The facts of `night`, read from the files under `dirs` (by default the
 * crew's folders in the current directory). Never throws for a missing or
 * unreadable file: it is recorded, and the report says so. `nightAtMs` (by
 * default NIGHT_AT from the environment, else 02:00 UTC) places the log's
 * lines that name no night.
 */
export async function gatherFacts(
  night: string,
  dirs: FactDirs = factDirs(),
  nightAtMs: number = nightAtMsFromEnv(process.env),
): Promise<NightFacts> {
  requireNight(night);
  const inputs: NightInputs = {
    manifest: await loadJson("manifest", join(dirs.morning, `manifest-${night}.json`), (json) =>
      checkManifest(json, night),
    ),
    matrix: await loadMatrix(night, dirs.morning),
    resurrection: await loadJson("resurrection", join(dirs.morning, `resurrect-${night}.json`), checkResurrection),
    gate: await loadGates(night, dirs.gate),
    events: await loadEvents(night, join(dirs.runs, EVENTS_FILE), nightAtMs),
    cycles: await loadCycles(join(dirs.morning, cyclesFileName(night))),
  };
  return assembleFacts(night, inputs);
}

// ---------------------------------------------------------------------------
// From the files to the facts

function countEvents(events: readonly NightEvent[], names: ReadonlySet<string>): number {
  return events.filter((event) => names.has(eventKey(event.event))).length;
}

type Outcome = keyof OutageOutcomes;

/** Which outcome wins when an outage's lines say more than one: a kill beats a miss, a miss beats a failure. */
const OUTCOME_RANK: Readonly<Record<Outcome, number>> = { unknown: 0, failed: 1, missed: 2, killed: 3 };

function outcomeOf(key: string): Outcome | undefined {
  if (OUTAGE_KILLED_EVENTS.has(key)) {
    return "killed";
  }
  if (OUTAGE_MISSED_EVENTS.has(key)) {
    return "missed";
  }
  return OUTAGE_FAILED_EVENTS.has(key) ? "failed" : undefined;
}

/** Which outage a line is about: its plan hash, else its outage number. */
function outageKeyOf(event: NightEvent): string | undefined {
  return fieldText(event, ["plan_hash", "outage"]);
}

/**
 * Every outage of the log by outcome. Each `outage_started` opens one; a later
 * line about the same outage (same plan hash, else same outage number) says how
 * it went, and the latest outage of that key takes it, so a restarted outage
 * generator that plans the same outage again is counted twice.
 */
export function outageOutcomesOf(events: readonly NightEvent[]): OutageOutcomes {
  const outages: { key: string | undefined; outcome: Outcome }[] = [];
  for (const event of events) {
    const name = eventKey(event.event);
    const key = outageKeyOf(event);
    if (OUTAGE_EVENTS.has(name)) {
      outages.push({ key, outcome: "unknown" });
      continue;
    }
    const outcome = outcomeOf(name);
    const outage = outcome === undefined ? undefined : outages.findLast((candidate) => candidate.key === key);
    if (outage !== undefined && outcome !== undefined && OUTCOME_RANK[outcome] > OUTCOME_RANK[outage.outcome]) {
      outage.outcome = outcome;
    }
  }
  const counts: OutageOutcomes = { killed: 0, missed: 0, failed: 0, unknown: 0 };
  for (const outage of outages) {
    counts[outage.outcome] += 1;
  }
  return counts;
}

/** The log's `order_stuck` and `double_picked` lines, counted; undefined when it has neither, as older logs do not. */
export function killedOrdersOf(events: readonly NightEvent[]): KilledOrders | undefined {
  const stuck = countEvents(events, new Set([ORDER_STUCK_EVENT]));
  const doublePicked = countEvents(events, new Set([DOUBLE_PICKED_EVENT]));
  return stuck === 0 && doublePicked === 0 ? undefined : { stuck, doublePicked };
}

/**
 * When the night began and ended, how many outages it had and how they went,
 * what the killed ones left of their orders, and how many workers died; null
 * without a log.
 */
export function timeOfDeathOf(log: EventLog | null): TimeOfDeath {
  if (log === null) {
    return { startedAt: null, endedAt: null, outages: null, workersDied: null };
  }
  const times = log.events.map((event) => event.at).sort(compareText);
  const killedOrders = killedOrdersOf(log.events);
  return {
    startedAt: times.at(0) ?? null,
    endedAt: times.at(-1) ?? null,
    outages: countEvents(log.events, OUTAGE_EVENTS),
    workersDied: countEvents(log.events, WORKER_DEATH_EVENTS),
    outcomes: outageOutcomesOf(log.events),
    ...(killedOrders === undefined ? {} : { killedOrders }),
  };
}

// ---------------------------------------------------------------------------
// Stuck orders no sweep has judged yet

const MINUTE_MS = 60_000;

/** `ms` in minutes, to two decimals. */
function minutesOf(ms: number): number {
  return Math.round((ms / MINUTE_MS) * 100) / 100;
}

/**
 * The night's own sweep: when it ran, by its last `sweep_finished` line, else
 * its last `sweep_started` line, and the Coroner's threshold when the
 * `sweep_finished` line carries it as `stuckAfterMs`. Null without either line.
 */
export function nightSweepOf(events: readonly NightEvent[]): NightSweep | null {
  const finished = events.findLast((event) => eventKey(event.event) === SWEEP_FINISHED_EVENT);
  const line = finished ?? events.findLast((event) => eventKey(event.event) === SWEEP_STARTED_EVENT);
  if (line === undefined) {
    return null;
  }
  const threshold = finished?.detail.stuckAfterMs;
  return isNonNegativeInteger(threshold)
    ? { at: line.at, stuckAfterMs: threshold, stuckAfterMinutes: minutesOf(threshold) }
    : { at: line.at };
}

/** What the crew left that can say an order was swept. */
export type CrewWord = {
  manifest: Manifest | null;
  /** The night's own resurrect summary. */
  own: ResurrectionFacts | null;
  cycles: CycleLog | null;
  /** Who waits for a person, as the facts say (purgatoryWithCycles). */
  purgatory: readonly PurgatoryOrder[] | null;
};

/** A summary that did something but names no order ids, as one written before the ids were recorded: nobody can tell which orders it covered. */
function namesNoOrders(summary: ResurrectionFacts): boolean {
  const acted = summary.resurrected + summary.skipped + summary.failed + summary.deadLettered;
  return summary.orders === undefined && acted > 0;
}

function summaryOrderIds(summary: ResurrectionFacts): string[] {
  const orders = summary.orders;
  return orders === undefined ? [] : [...orders.resurrected, ...orders.skipped, ...orders.failed, ...orders.deadLettered];
}

/**
 * Every order the crew has a word on: brought back, left alone, failed or
 * dead-lettered by the night's resurrect step or any cycle; in Purgatory or a
 * cycle's Purgatory; or listed in the night's manifest, which the night's sweep
 * judged. Null when a summary that did something names no order ids.
 */
export function ordersWithWord(word: CrewWord): Set<string> | null {
  const records: CycleRecord[] = word.cycles?.records ?? [];
  const summaries: ResurrectionFacts[] = word.own === null ? [...records] : [word.own, ...records];
  if (summaries.some(namesNoOrders)) {
    return null;
  }
  return new Set([
    ...summaries.flatMap(summaryOrderIds),
    ...records.flatMap((record) => record.purgatory.map((order) => order.orderId)),
    ...(word.purgatory ?? []).map((order) => order.orderId),
    ...(word.manifest?.entries ?? []).map((entry) => entry.orderId),
  ]);
}

/** Whole minutes from `from` to `to`; undefined when either is not a time, or `to` comes first. */
function minutesBetween(from: string, to: string): number | undefined {
  const ms = Date.parse(to) - Date.parse(from);
  return Number.isFinite(ms) && ms >= 0 ? Math.floor(ms / MINUTE_MS) : undefined;
}

function unsweptOrder(event: NightEvent, orderId: string, sweep: NightSweep | null): UnsweptOrder {
  const point = fieldText(event, ["point"]);
  const order: UnsweptOrder = { orderId, stuckAt: event.at, ...(point === undefined ? {} : { point }) };
  const minutes = sweep === null ? undefined : minutesBetween(event.at, sweep.at);
  return minutes === undefined ? order : { ...order, minutesBeforeSweep: minutes };
}

/**
 * The stuck orders no sweep has judged yet: every order an `order_stuck` line
 * of the night names (by `order_id`) that the crew has no word on
 * (ordersWithWord), each once, in the order they got stuck. A `double_picked`
 * order was finished by a second worker, so it is never one. Empty when the log
 * names no stuck order; null without a log, or when the log names stuck orders
 * and a summary names no order ids, so nobody can tell.
 */
export function unsweptOf(log: EventLog | null, word: CrewWord, sweep: NightSweep | null): UnsweptOrder[] | null {
  if (log === null) {
    return null;
  }
  const stuck = log.events.filter((event) => eventKey(event.event) === ORDER_STUCK_EVENT);
  if (stuck.length === 0) {
    return [];
  }
  const said = ordersWithWord(word);
  if (said === null) {
    return null;
  }
  const orders: UnsweptOrder[] = [];
  for (const event of stuck) {
    const orderId = fieldText(event, ["order_id", "orderId"]);
    if (orderId !== undefined && !said.has(orderId) && !orders.some((order) => order.orderId === orderId)) {
      orders.push(unsweptOrder(event, orderId, sweep));
    }
  }
  return orders.sort((a, b) => compareText(a.stuckAt, b.stuckAt));
}

function addClasses(a: Readonly<Record<string, number>>, b: Readonly<Record<string, number>>): Record<string, number> {
  const sum: Record<string, number> = { ...a };
  for (const [name, count] of Object.entries(b)) {
    sum[name] = (sum[name] ?? 0) + count;
  }
  return sum;
}

function distinct(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

/**
 * The orders of several runs, each listed once: an order two sweeps left
 * alone, or that failed or was dead-lettered twice, is one order. An order
 * left alone by one sweep and brought back by a later one counts as brought
 * back only, as it was not left alone in the end.
 */
export function distinctOrders(parts: readonly ResurrectionOrders[]): ResurrectionOrders {
  const resurrected = distinct(parts.flatMap((part) => part.resurrected));
  const back = new Set(resurrected);
  return {
    resurrected,
    skipped: distinct(parts.flatMap((part) => part.skipped)).filter((id) => !back.has(id)),
    failed: distinct(parts.flatMap((part) => part.failed)),
    deadLettered: distinct(parts.flatMap((part) => part.deadLettered)),
  };
}

type OrderCount = "skipped" | "failed" | "deadLettered";

/**
 * Several Resurrector summaries as one. Orders brought back and money
 * protected add up (no order is resurrected twice). Orders left alone, failed
 * or dead-lettered count once each, by their ids (distinctOrders); a summary
 * that names no ids adds its counts as they are. The ids are kept when every
 * summary had them.
 */
export function combineResurrections(parts: readonly ResurrectionFacts[]): ResurrectionFacts {
  const known = parts.flatMap((part) => (part.orders === undefined ? [] : [part.orders]));
  const orders = distinctOrders(known);
  const unnamed = (field: OrderCount): number =>
    parts.filter((part) => part.orders === undefined).reduce((sum, part) => sum + part[field], 0);
  const combined: ResurrectionFacts = {
    resurrected: parts.reduce((sum, part) => sum + part.resurrected, 0),
    byClass: parts.reduce<Record<string, number>>((sum, part) => addClasses(sum, part.byClass), {}),
    skipped: orders.skipped.length + unnamed("skipped"),
    failed: orders.failed.length + unnamed("failed"),
    deadLettered: orders.deadLettered.length + unnamed("deadLettered"),
    moneyProtectedCents: parts.reduce((sum, part) => sum + part.moneyProtectedCents, 0),
  };
  return parts.length > 0 && known.length === parts.length ? { ...combined, orders } : combined;
}

/**
 * What the Resurrector did for the night: its own resurrect step and every
 * cycle of the shift, combined (combineResurrections). Without cycles it is
 * the night's own summary as it is; null when there is neither.
 */
export function resurrectionTotals(own: ResurrectionFacts | null, cycles: CycleLog | null): ResurrectionTotals | null {
  const records = cycles?.records ?? [];
  if (records.length === 0) {
    return own;
  }
  return {
    ...combineResurrections(own === null ? records : [own, ...records]),
    parts: { ownSweep: own, cycles: combineResurrections(records), cycleCount: records.length },
  };
}

/** When a cycle finished, for ordering the cycles: its `at` in epoch milliseconds, or 0 when that is not a time. */
function cycleTime(record: CycleRecord): number {
  const time = Date.parse(record.at);
  return Number.isFinite(time) ? time : 0;
}

/**
 * The cycles' latest word on every order one of them left in Purgatory or
 * brought back: the order's Purgatory entry while it waits, null once it was
 * brought back. The records are read in the order of their `at` (file order
 * for ties); within one record its Purgatory comes first, and what its drain
 * brought back after, as the cycle ran them. An order is listed where its
 * latest Purgatory entry put it.
 */
export function cyclesWord(records: readonly CycleRecord[]): Map<string, PurgatoryOrder | null> {
  const word = new Map<string, PurgatoryOrder | null>();
  for (const record of [...records].sort((a, b) => cycleTime(a) - cycleTime(b))) {
    for (const order of record.purgatory) {
      word.delete(order.orderId);
      word.set(order.orderId, order);
    }
    for (const orderId of record.orders?.resurrected ?? []) {
      word.set(orderId, null);
    }
  }
  return word;
}

/**
 * Who waits for a person: the manifest's QUARANTINE and RECONCILE orders, then
 * every order a sweep cycle of the shift left in Purgatory that nothing later
 * took out of it. An order leaves when the cycles' latest word on it is that
 * one brought it back (cyclesWord: a later cycle that puts it back in
 * Purgatory wins), when the night's own resurrect step brought it back (`own`,
 * which runs after every cycle of the night), or when the manifest lists it
 * at all: the manifest is the night's latest word on every order, so it either
 * lists the order in Purgatory itself or classes it as one the crew can bring
 * back. Null when the manifest could not be read and no cycle's order is left.
 */
export function purgatoryWithCycles(
  manifest: Manifest | null,
  cycles: CycleLog | null,
  own: ResurrectionFacts | null = null,
): PurgatoryOrder[] | null {
  const fromManifest = manifest === null ? [] : purgatoryOf(manifest);
  const manifestSays = new Set((manifest?.entries ?? []).map((entry) => entry.orderId));
  const ownBack = new Set(own?.orders?.resurrected ?? []);
  const fromCycles: PurgatoryOrder[] = [];
  for (const [orderId, order] of cyclesWord(cycles?.records ?? [])) {
    if (order !== null && !manifestSays.has(orderId) && !ownBack.has(orderId)) {
      fromCycles.push(order);
    }
  }
  if (manifest === null && fromCycles.length === 0) {
    return null;
  }
  return [...fromManifest, ...fromCycles];
}

type PurgatoryEntry = ManifestEntry & { class: PurgatoryClass };

function isPurgatoryEntry(entry: ManifestEntry): entry is PurgatoryEntry {
  return entry.class === "QUARANTINE" || entry.class === "RECONCILE";
}

function checkFor(entry: PurgatoryEntry): string {
  if (entry.class === "QUARANTINE") {
    return "look up the order's charges, stock and shipment by hand; the crew will not touch it";
  }
  const charges = entry.confirmedSteps.charge ?? [];
  return charges.length === 0
    ? "decide which charge to keep and approve refunding the others"
    : `decide which of ${charges.join(", ")} to keep and approve refunding the others`;
}

/** Every quarantined or reconcile order in the manifest, with the reason that decided it and what to check. */
export function purgatoryOf(manifest: Manifest): PurgatoryOrder[] {
  return manifest.entries.filter(isPurgatoryEntry).map((entry) => ({
    orderId: entry.orderId,
    class: entry.class,
    evidence: entry.reasons.at(0) ?? entry.explanation,
    check: checkFor(entry),
  }));
}

/** A round SonarQube judged: it has findings and a quality gate other than NONE, so the matrix was re-run. */
export type JudgedRound = GateRound & { findings: RoundFindings };

function isJudged(round: GateRound): round is JudgedRound {
  return round.findings !== undefined && round.findings.qualityGate.status !== "NONE";
}

/** Rules with new issues in an earlier judged round and none in the last one, in order. */
export function rulesFixed(judged: readonly JudgedRound[]): string[] {
  const last = judged.at(-1);
  if (last === undefined) {
    return [];
  }
  const open = new Set(last.findings.issues.map((issue) => issue.rule));
  const before = judged.slice(0, -1).flatMap((round) => round.findings.issues.map((issue) => issue.rule));
  return [...new Set(before)].filter((rule) => !open.has(rule)).sort(compareText);
}

/** One pull request as the Gatekeeper recorded it. */
export function surgeryOf(record: GateRecord): SurgeryFacts {
  const judged = record.rounds.filter(isJudged);
  return {
    pr: record.pr,
    job: record.job,
    branch: record.branch,
    rounds: record.rounds.length,
    status: record.outcome?.status ?? "in-progress",
    reason: record.outcome?.reason ?? null,
    qualityGate: judged.at(-1)?.findings.qualityGate.status ?? null,
    ci: judged.at(-1)?.findings.ci?.summary ?? null,
    rulesFixed: rulesFixed(judged),
  };
}

function cellOf(row: { job: string; point: string }): CellRef {
  return { job: row.job, point: row.point };
}

function redAfterOf(gates: readonly GateRecord[]): CellRef[] | null {
  const lastJudged = gates.flatMap((record) => record.rounds.filter(isJudged).slice(-1));
  return lastJudged.length === 0 ? null : lastJudged.flatMap((round) => round.findings.redCells.map(cellOf));
}

function isNightMode(value: unknown): value is NightMode {
  return (NIGHT_MODES as readonly unknown[]).includes(value);
}

/**
 * How the night ran, as the `mode` of its log lines says: keyless when any line
 * says keyless, as stand-ins then played a part in it; else live when a line
 * says so; else null.
 */
export function nightModeOf(events: readonly NightEvent[]): NightMode | null {
  const modes = events.map((event) => event.detail.mode).filter(isNightMode);
  if (modes.includes("keyless")) {
    return "keyless";
  }
  return modes.includes("live") ? "live" : null;
}

function isTriageEntry(value: unknown): value is TriageEntry {
  return (
    isObject(value) &&
    typeof value.job === "string" &&
    isNonNegativeInteger(value.red) &&
    typeof value.operated === "boolean" &&
    typeof value.reason === "string"
  );
}

/** The Surgeon's last triage in the night's log, by job; empty when no Surgeon's line carries one. */
export function triageOf(events: readonly NightEvent[]): Map<string, TriageEntry> {
  const latest = events
    .filter((event) => eventKey(event.role) === "surgeon")
    .map((event) => event.detail[TRIAGE_FIELD])
    .filter((value): value is unknown[] => Array.isArray(value))
    .at(-1);
  const entries = (latest ?? []).filter(isTriageEntry).map((entry): [string, TriageEntry] => [entry.job, entry]);
  return new Map<string, TriageEntry>(entries);
}

/**
 * The red cells of the last round the Gatekeeper judged on `job`'s pull
 * requests (the latest that has one): its re-run on the job's branch. Every
 * red cell of it counts, as the Gatekeeper counts them. Null when none was judged.
 */
function redAfterFor(job: string, gates: readonly GateRecord[]): number | null {
  const lastJudged = gates
    .filter((record) => record.job === job)
    .flatMap((record) => record.rounds.filter(isJudged).slice(-1))
    .at(-1);
  return lastJudged === undefined ? null : lastJudged.findings.redCells.filter((cell) => !cell.ok).length;
}

/**
 * Whether a cell ran and broke an invariant, as crew/jobs.ts counts red. A cell
 * that could not run has an `error`, and is not red.
 */
function isRedCell(row: MatrixRow): boolean {
  return !row.ok && row.error === undefined;
}

/** The cells of `rows` that could not run, with their error, in the matrix's order. */
function notRunCells(rows: readonly MatrixRow[]): (CellRef & { error: string })[] {
  return rows.flatMap((row) => (row.error === undefined ? [] : [{ job: row.job, point: row.point, error: row.error }]));
}

function jobAutopsy(
  job: string,
  rows: readonly MatrixRow[],
  gates: readonly GateRecord[],
  triage: ReadonlyMap<string, TriageEntry>,
): JobAutopsy {
  const own = rows.filter((row) => row.job === job);
  const red = own.filter(isRedCell);
  const notRun = notRunCells(own).map((cell) => ({ point: cell.point, error: cell.error }));
  const operated = gates.some((record) => record.job === job) || triage.get(job)?.operated === true;
  return {
    job,
    cells: own.length,
    redBefore: red.length,
    redPoints: red.map((row) => row.point),
    ...(notRun.length === 0 ? {} : { couldNotRun: notRun, cellsRan: own.length - notRun.length }),
    operated,
    redAfter: redAfterFor(job, gates),
    reason: operated ? null : (triage.get(job)?.reason ?? null),
  };
}

/** Every job of the matrix, in the order the matrix first names it, before and after. */
export function jobAutopsies(
  rows: readonly MatrixRow[],
  gates: readonly GateRecord[],
  events: readonly NightEvent[] = [],
): JobAutopsy[] {
  const triage = triageOf(events);
  return [...new Set(rows.map((row) => row.job))].map((job) => jobAutopsy(job, rows, gates, triage));
}

/**
 * The crash matrix in numbers, with the red cells before and after the
 * Gatekeeper's re-runs, whole and per job, and the cells that could not run,
 * which are not red.
 */
export function autopsyOf(matrix: MatrixFile, gates: readonly GateRecord[], events: readonly NightEvent[] = []): AutopsyFacts {
  const notRun = notRunCells(matrix.rows);
  return {
    file: matrix.file,
    latest: matrix.latest,
    cells: matrix.rows.length,
    redBefore: matrix.rows.filter(isRedCell).map(cellOf),
    ...(notRun.length === 0 ? {} : { couldNotRun: notRun }),
    redAfter: redAfterOf(gates),
    jobs: jobAutopsies(matrix.rows, gates, events),
    duplicateChargeCents: matrix.rows.reduce((sum, row) => sum + row.duplicateChargeCents, 0),
    duplicateShipments: matrix.rows.reduce((sum, row) => sum + row.duplicateShipments, 0),
  };
}

function sourceProblems(files: readonly SourceFile[]): Problem[] {
  return files.flatMap((file): Problem[] => {
    if (file.status === "read") {
      return [];
    }
    const why = file.reason === undefined ? "" : `: ${file.reason}`;
    return [{ source: file.source, at: null, who: SOURCE_AUTHORS[file.source], what: `${shortPath(file.path)} is ${file.status}${why}` }];
  });
}

function matrixProblems(matrix: MatrixFile | null): Problem[] {
  return (matrix?.rows ?? []).flatMap((row): Problem[] =>
    row.error === undefined
      ? []
      : [{ source: "matrix", at: null, who: SOURCE_AUTHORS.matrix, what: `${row.job} at ${row.point} could not run: ${row.error}` }],
  );
}

function resurrectorProblem(what: string): Problem {
  return { source: "resurrection", at: null, who: SOURCE_AUTHORS.resurrection, what };
}

function cycleProblems(cycles: CycleLog | null): Problem[] {
  if (cycles === null || cycles.unreadableLines === 0) {
    return [];
  }
  return [resurrectorProblem(`${plural(cycles.unreadableLines, "line", "lines")} of ${shortPath(cycles.path)} could not be read`)];
}

function resurrectionProblems(summary: ResurrectionFacts | null): Problem[] {
  const problems: Problem[] = [];
  if (summary !== null && summary.failed > 0) {
    problems.push(resurrectorProblem(`${plural(summary.failed, "order", "orders")} failed to resurrect`));
  }
  if (summary !== null && summary.deadLettered > 0) {
    const jobs = plural(summary.deadLettered, "recovery job", "recovery jobs");
    problems.push(resurrectorProblem(`${jobs} landed on the dead-letter list`));
  }
  return problems;
}

function gatekeeperProblem(what: string): Problem {
  return { source: "gate", at: null, who: SOURCE_AUTHORS.gate, what };
}

function roundProblems(pr: number, round: GateRound): Problem[] {
  const problems: Problem[] = [];
  const attempts = round.fix?.attempts;
  if (attempts !== undefined && attempts > 1) {
    problems.push(gatekeeperProblem(`Tirion needed ${attempts} attempts in round ${round.round} of pull request #${pr}`));
  }
  const outcome = round.fix?.tirion?.outcome;
  if (outcome !== undefined && outcome.status !== TIRION_COMPLETED) {
    const why = outcome.reason === undefined ? "" : ` (${outcome.reason})`;
    problems.push(gatekeeperProblem(`Tirion ended round ${round.round} of pull request #${pr} ${outcome.status}${why}`));
  }
  return problems;
}

/** What went wrong in the Gatekeeper's records: a pull request left to a human, and Tirion runs that were retried or did not finish. */
export function gateProblems(records: readonly GateRecord[]): Problem[] {
  return records.flatMap((record) => {
    const outcome =
      record.outcome?.status === "needs-human"
        ? [gatekeeperProblem(`pull request #${record.pr} needs a human: ${record.outcome.reason}`)]
        : [];
    return [...outcome, ...record.rounds.flatMap((round) => roundProblems(record.pr, round))];
  });
}

/** The first of `fields` the line carries as non-blank text or a whole number, as text. */
function fieldText(event: NightEvent, fields: readonly string[]): string | undefined {
  for (const field of fields) {
    const value = event.detail[field];
    if (typeof value === "string" && value.trim() !== "") {
      return value.trim();
    }
    if (isNonNegativeInteger(value)) {
      return String(value);
    }
  }
  return undefined;
}

function isResumeEvent(name: string): boolean {
  return eventKey(name)
    .split("_")
    .some((word) => RESUME_WORDS.has(word));
}

/** Where in the night's steps a line happened: `from step 3 of 6` for a resume, `at step probe` for anything else. */
export function stepPhrase(event: NightEvent): string | undefined {
  const step = fieldText(event, STEP_FIELDS);
  if (step === undefined) {
    return undefined;
  }
  const total = fieldText(event, STEP_TOTAL_FIELDS);
  const of = total === undefined ? "" : ` of ${total}`;
  return `${isResumeEvent(event.event) ? "from" : "at"} step ${step}${of}`;
}

/**
 * A line of the log that failed, timed out, was retried or restarted, as
 * "What went wrong" lists it: its event, the step it names (unless its text
 * already names one) and what it says happened.
 */
export function problemOfEvent(event: NightEvent): Problem {
  const detail = fieldText(event, DETAIL_FIELDS);
  const step = detail !== undefined && MENTIONS_STEP.test(detail) ? undefined : stepPhrase(event);
  const head = step === undefined ? event.event : `${event.event} ${step}`;
  return { source: "events", at: event.at, who: event.role, what: detail === undefined ? head : `${head}: ${detail}` };
}

/** Lines "What went wrong" does not list one by one: a child's deaths are grouped (deathProblems), and its restarts follow from them. */
const GROUPED_EVENTS: ReadonlySet<string> = new Set([CHILD_DEATH_EVENT, CHILD_RESTART_EVENT, DOUBLE_PICKED_EVENT]);

/**
 * Whether a line belongs under "What went wrong": it says something failed,
 * timed out, was retried or restarted, and is not listed some other way. An
 * outage that missed (its worker finished, or left the order, before the
 * kill), or that tried another order because another worker took the last one
 * first, is the shop working as it always does; "Time of death" counts how
 * each outage ended.
 */
export function isListedProblem(event: Pick<NightEvent, "event">): boolean {
  const key = eventKey(event.event);
  const usual = GROUPED_EVENTS.has(key) || OUTAGE_MISSED_EVENTS.has(key) || key === OUTAGE_RETRY_EVENT;
  return !usual && isTroubleEvent(event.event);
}

/** Why a child died, as its death line says: its cause, else how it ended. */
function deathCauseOf(event: NightEvent): string {
  const cause = fieldText(event, ["cause"]);
  if (cause !== undefined) {
    return cause;
  }
  const { exit_code: code, exit_signal: signal } = event.detail;
  if (typeof signal === "string" && signal !== "") {
    return `signal ${signal}, with no error on its stderr`;
  }
  return typeof code === "number" ? `exit code ${code}, with no error on its stderr` : "no cause recorded";
}

/**
 * Every death of night-shift's children, one line per child and cause, with
 * how often it happened and the first and last time, in the order each first
 * happened.
 */
export function deathProblems(events: readonly NightEvent[]): Problem[] {
  const groups = new Map<string, Problem & { repeated: NonNullable<Problem["repeated"]> }>();
  for (const event of events.filter((candidate) => eventKey(candidate.event) === CHILD_DEATH_EVENT)) {
    const child = fieldText(event, ["child"]) ?? "a child";
    const cause = deathCauseOf(event);
    const key = JSON.stringify([child, cause]);
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, { source: "events", at: event.at, who: child, what: cause, repeated: { verb: "died", count: 1, lastAt: event.at } });
    } else {
      group.repeated.count += 1;
      group.repeated.lastAt = event.at;
    }
  }
  return [...groups.values()];
}

/** Every order two legacy workers ran at once, by the outage generator's `double_picked` lines. */
export function doublePickedProblems(events: readonly NightEvent[]): Problem[] {
  return events
    .filter((event) => eventKey(event.event) === DOUBLE_PICKED_EVENT)
    .map((event): Problem => {
      const order = fieldText(event, ["order_id", "orderId"]) ?? "an order whose id the log does not give";
      const status = fieldText(event, ["status"]);
      const ended = status === undefined ? "" : ` (it ended ${status})`;
      return { source: "events", at: event.at, who: event.role, what: `two legacy workers on one order: ${order}${ended}` };
    });
}

function eventProblems(log: EventLog | null): Problem[] {
  if (log === null) {
    return [];
  }
  const troubled = log.events.filter(isListedProblem);
  const problems = [...troubled.map(problemOfEvent), ...doublePickedProblems(log.events), ...deathProblems(log.events)];
  if (log.unreadableLines > 0) {
    const lines = plural(log.unreadableLines, "line", "lines");
    problems.push({
      source: "events",
      at: null,
      who: SOURCE_AUTHORS.events,
      what: `${lines} of ${shortPath(log.path)} could not be read`,
    });
  }
  return problems;
}

function tirionCosts(record: GateRecord): CostLine[] {
  return record.rounds.flatMap((round): CostLine[] => {
    const tirion = round.fix?.tirion;
    return tirion === undefined
      ? []
      : [{ what: `Tirion, pull request #${record.pr} round ${round.round}`, usd: roundUsd(tirion.costUsd) }];
  });
}

function eventCost(event: NightEvent, gatesRead: boolean): CostLine[] {
  const amount = event.detail.costUsd ?? event.detail.cost_usd;
  if (typeof amount !== "number" || !Number.isFinite(amount) || amount < 0) {
    return [];
  }
  const billedByGate = gatesRead && eventKey(event.role) === "gatekeeper" && eventKey(event.event) === GATE_TIRION_EVENT;
  return billedByGate ? [] : [{ what: costLabelOf(event), usd: roundUsd(amount) }];
}

function crewName(role: string): string {
  const key = eventKey(role);
  return Object.hasOwn(CREW_NAMES, key) ? CREW_NAMES[key] : role.trim();
}

function capitalized(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * A cost line's name, for people: the line's own `costLabel` when it carries
 * one; else `Tirion, the Surgeon` for a Tirion run and `The Night Clerk: voice`
 * for anything else, with ` on <job>` when the line names its job.
 */
export function costLabelOf(event: NightEvent): string {
  const label = fieldText(event, COST_LABEL_FIELDS);
  if (label !== undefined) {
    return label;
  }
  const job = fieldText(event, ["job"]);
  const onJob = job === undefined ? "" : ` on ${job}`;
  const who = crewName(event.role);
  const words = eventKey(event.event).split("_");
  return words.includes("tirion") ? `Tirion, ${who}${onJob}` : capitalized(`${who}: ${words.join(" ")}${onJob}`);
}

/**
 * Model cost: every Tirion run in the Gatekeeper's records, and every line of
 * the log that carries a `costUsd` (or `cost_usd`). The Gatekeeper's own
 * `tirion-finished` lines are left out when its records were read, as the
 * records already bill those runs.
 */
export function billOf(gates: readonly GateRecord[] | null, events: readonly NightEvent[]): Bill {
  const lines = [...(gates ?? []).flatMap(tirionCosts), ...events.flatMap((event) => eventCost(event, gates !== null))];
  return { lines, totalUsd: roundUsd(lines.reduce((sum, line) => sum + line.usd, 0)) };
}

/** Reduce what the files held to the night's facts. Pure. */
export function assembleFacts(night: string, inputs: NightInputs): NightFacts {
  // The cycles' file is the Resurrector's too, listed right after its summary.
  const sources = SOURCES.flatMap((source) => [...inputs[source].files, ...(source === "resurrection" ? (inputs.cycles?.files ?? []) : [])]);
  const log = inputs.events.value;
  const gates = inputs.gate.value;
  const manifest = inputs.manifest.value;
  const matrix = inputs.matrix.value;
  const cycles = inputs.cycles?.value ?? null;
  const events = log?.events ?? [];
  const resurrection = resurrectionTotals(inputs.resurrection.value, cycles);
  const purgatory = purgatoryWithCycles(manifest, cycles, inputs.resurrection.value);
  const nightSweep = nightSweepOf(events);
  return {
    night,
    mode: nightModeOf(events),
    sources,
    timeOfDeath: timeOfDeathOf(log),
    resurrection,
    purgatory,
    unswept: unsweptOf(log, { manifest, own: inputs.resurrection.value, cycles, purgatory }, nightSweep),
    nightSweep,
    surgery: gates === null ? null : gates.map(surgeryOf),
    autopsy: matrix === null ? null : autopsyOf(matrix, gates ?? [], events),
    wentWrong: [
      ...sourceProblems(sources),
      ...matrixProblems(matrix),
      ...resurrectionProblems(resurrection),
      ...cycleProblems(cycles),
      ...gateProblems(gates ?? []),
      ...eventProblems(log),
    ],
    bill: billOf(gates, events),
    events,
  };
}
