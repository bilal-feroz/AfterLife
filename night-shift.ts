// `node night-shift.ts`: the whole night on one machine, with nobody watching.
//
// It starts four child processes, each `node <script>` from this checkout:
//
//   services  services/start-all.ts  the four mock services, on SERVICES_BASE_PORT (default 4100) and the three after it
//   traffic   chaos/traffic.ts       a steady stream of orders and the legacy workers that process them
//   outage    chaos/outage.ts        real outages: legacy workers SIGKILLed mid-job, and payment trouble
//   crew      crew/scheduler.ts      the sweep-and-resurrect cycle, and the night once per night window
//
// All four share one shop database (SHOP_DB, default `.afterlife/shop.db`) and
// the services' URLs. Before it starts anything, night-shift checks that none
// of the four service ports is one fetch refuses to connect to (a bad port in
// the Fetch standard), then binds each on 127.0.0.1 and closes it again: when
// one is refused or cannot be bound, it exits with code 2 and one plain message
// on stderr naming the port, the error and the fix (SERVICES_BASE_PORT). The services start first, and
// the others start only once all four answer `GET /health`, however long that
// takes: night-shift logs to the night's log when the wait starts, and once a
// minute after that with the services' last death's cause. SIGINT or SIGTERM
// still stops everything while it waits.
//
// The shop's warehouse gets deliveries all night: unless night-shift's own
// environment sets INVENTORY_RESTOCK_BELOW, the children get it at
// NIGHT_RESTOCK_BELOW (100), so a SKU below 100 units gets
// INVENTORY_DELIVERY_UNITS (default 1000) more before its next reservation.
//
// A child that dies is started again after a capped backoff:
// NIGHT_SHIFT_RESTART_MS (default 1 s), doubled for every quick death in a row,
// at most NIGHT_SHIFT_RESTART_CAP_MS (default 60 s). A child that ran for
// HEALTHY_AFTER_MS before it died starts the count again. Every death and
// restart is a line of the night's log (crew/log.ts, role night-shift), and
// every death line names its cause: the first error line of the child's
// stderr, Node's warnings and stack frames left out. A crew killed mid-night
// resumes from its last checkpoint when it comes back.
//
// Every child's stdout and stderr are appended to `runs/<child>.log`, so
// nothing is lost. The outage generator's lines about each outage
// (CHAOS_EVENTS: how it started, the kill or the miss, each retry on another
// order when another worker took the last one first, what became of each
// order, the payment trouble, and every failure) also go to the night's log,
// with role chaos, a readable message, and the order id, plan hash and crash
// point in the details. The crew's scheduler's `night_skipped` line, logged
// once when NIGHT_CATCH_UP=off skips the night whose window had begun before
// the shift started, goes there too, with role scheduler, so a reader of the
// log sees why no night ran at the start. Night-shift passes NIGHT_CATCH_UP to
// the crew as it is (it only checks it), with no default of its own.
//
// Night-shift's own lines and the chaos lines name the night their time
// belongs to (crew/night-window.ts, by NIGHT_AT), so the Morning Report of a
// night covers the whole shift before it.
//
// SIGINT or SIGTERM stops the children in reverse order, the services last:
// each is asked to stop (SIGTERM; on Windows, where Node can only end a process
// outright, the console's Ctrl+C has already asked it), given
// NIGHT_SHIFT_STOP_GRACE_MS (default 10 s), and then killed together with
// whatever it started. A second signal cuts the wait short.
//
// The crew is keyless unless AFTERLIFE_LIVE=1, as the crew itself decides.

import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { CRASH_POINT_ENV } from "./chaos/crashpoints.ts";
import type { ChildExit } from "./chaos/harness.ts";
import { shopEnv } from "./chaos/jobs.ts";
import { requirePositiveInteger, systemLoopClock, type LoopClock } from "./chaos/loop.ts";
import { OUTAGE_NAME } from "./chaos/outage.ts";
import { NIGHT_SHIFT_ROLE } from "./crew/agents.ts";
import { afterlifeTimeZone, clockTime as zonedClockTime } from "./crew/clerk/time.ts";
import { modeOf, type NightMode } from "./crew/keyless.ts";
import { nightLog, nightLogPaths, RUNS_DIR } from "./crew/log.ts";
import { NIGHT_CRASH_ENV, NIGHT_HOLD_ENV } from "./crew/night.ts";
import { nightAtMsFromEnv, requireNightOfTime } from "./crew/night-window.ts";
import { catchUpWord, NIGHT_SKIPPED_EVENT, readNightCatchUp, SCHEDULER_NAME } from "./crew/scheduler.ts";
import { execCommand, type Exec } from "./crew/surgeon/exec.ts";
import {
  errorMessage,
  HOST,
  isFetchBadPort,
  isRecord,
  logLine,
  loopbackUrl,
  type LogEntry,
  type Logger,
} from "./services/kit/http.ts";
import { isMainModule, readInteger, readText, type Env } from "./services/kit/service.ts";
import { RESTOCK_BELOW_ENV, restockPolicyFromEnv } from "./services/inventory/server.ts";
import type { RestockPolicy } from "./services/inventory/store.ts";
import { DEFAULT_BASE_PORT, DEFAULT_DATA_DIR, SERVICE_NAMES, type ServiceUrls } from "./services/start-all.ts";
import { now as shopNow } from "./shop/clock.ts";
import { DEFAULT_SHOP_DB } from "./shop/worker.ts";

/** This checkout: the scripts night-shift starts are in it. */
export const ROOT = dirname(fileURLToPath(import.meta.url));

/** Names night-shift in its own JSON lines, as its role does in the night's log. */
export const NIGHT_SHIFT_NAME = NIGHT_SHIFT_ROLE;
/** The role the outage generator's lines take in the night's log. */
export const CHAOS_ROLE = "chaos";

export const RESTART_ENV = "NIGHT_SHIFT_RESTART_MS";
export const RESTART_CAP_ENV = "NIGHT_SHIFT_RESTART_CAP_MS";
export const STOP_GRACE_ENV = "NIGHT_SHIFT_STOP_GRACE_MS";
export const DEFAULT_RESTART_MS = 1000;
export const DEFAULT_RESTART_CAP_MS = 60_000;
/** A child that ran this long before it died was healthy: its next restart waits the shortest time again. */
export const HEALTHY_AFTER_MS = 60_000;
export const DEFAULT_STOP_GRACE_MS = 10_000;
/**
 * The INVENTORY_RESTOCK_BELOW the night's children get when night-shift's own
 * environment does not set it: a SKU below 100 units gets a delivery, so a
 * long night never runs out of stock.
 */
export const NIGHT_RESTOCK_BELOW = 100;
/** How often night-shift asks a child that is not ready yet whether it is. */
export const DEFAULT_READY_POLL_MS = 200;
/** How often night-shift says, in the night's log, that it is still waiting for a child. */
export const DEFAULT_WAIT_REPORT_MS = 60_000;
/** How many lines of a child's stderr night-shift keeps, Node's warnings and stack frames left out. */
export const STDERR_TAIL_LINES = 30;
/** The longest cause a death line quotes. */
export const MAX_CAUSE_CHARS = 300;
/** The exit code when a service port cannot be bound. */
export const PORTS_EXIT_CODE = 2;
/** Lists the port ranges Windows keeps for itself, where binding fails with EACCES. */
export const WINDOWS_EXCLUDED_PORTS_COMMAND = "netsh interface ipv4 show excludedportrange protocol=tcp";
const HEALTH_TIMEOUT_MS = 2000;
const HIGHEST_PORT = 65_535;

/** The outage generator's lines that also go to the night's log, with role chaos. */
export const CHAOS_EVENTS = [
  "outage_started",
  "worker_killed",
  "order_stuck",
  "double_picked",
  "crash_point_not_reached",
  "order_escaped",
  "outage_retried",
  "outage_failed",
  "disruption_started",
  "disruption_failed",
  "payments_restored",
  "payments_restore_failed",
] as const;

export type ChaosEvent = (typeof CHAOS_EVENTS)[number];

/**
 * Variables no child gets: a crash plan would pause the night's own workers or
 * hold the crew after a step or inside one, and a child that inherits the test
 * runner's context talks to the runner instead of running.
 */
export const DROPPED_CHILD_ENV: readonly string[] = ["NODE_TEST_CONTEXT", CRASH_POINT_ENV, NIGHT_CRASH_ENV, NIGHT_HOLD_ENV];

export type RestartPolicy = {
  /** The wait before a restart after a healthy run. */
  baseMs: number;
  /** The longest wait. */
  capMs: number;
  /** A child that ran this long before it died was healthy. */
  healthyAfterMs: number;
};

export type NightShiftConfig = {
  /** The children's working folder: `.afterlife/` and `runs/` are in it. */
  root: string;
  mode: NightMode;
  /** The one shop database every child uses, absolute. */
  shopDb: string;
  /** Where the services keep their databases, absolute. */
  servicesDataDir: string;
  basePort: number;
  urls: ServiceUrls;
  runsDir: string;
  /** AFTERLIFE_TZ: the clock of the night's text log. */
  timeZone: string;
  /** NIGHT_AT, in milliseconds after midnight UTC: which night each of night-shift's lines belongs to. */
  nightAtMs: number;
  /** The warehouse's deliveries, as the services get them (withNightRestock); undefined when turned off with a blank value. */
  restock: RestockPolicy | undefined;
  /** NIGHT_CATCH_UP as the crew's scheduler will read it: checked here, passed on as it is. */
  catchUp: boolean;
  policy: RestartPolicy;
  graceMs: number;
};

/** Writes one line of the night's log. */
export type ShiftLog = (role: string, event: string, message: string, details?: Record<string, unknown>) => void;

/** A child night-shift runs and restarts. */
export type ChildSpec = {
  /** Names its log, `runs/<name>.log`, and the child in log lines. */
  name: string;
  /** How the night's log names it, such as `the crew`. */
  label: string;
  /** Node's arguments, the script first. */
  args: readonly string[];
  env: Env;
  cwd: string;
  /** Gets every line the child prints on stdout, once the line is in the child's log. */
  onLine?: (line: string) => void;
  /**
   * Whether the child is ready now. Night-shift asks again and again after the
   * child's first start, and starts the next child only once it says true.
   */
  ready?: () => Promise<boolean>;
};

/** One run of a child. */
export type RunningChild = {
  spec: ChildSpec;
  child: ChildProcess;
  pid: number | undefined;
  /** When it started, on the supervisor's clock. */
  startedAtMs: number;
  /** Resolves once it has exited and all its output is in its log. Never rejects. */
  exited: Promise<ChildExit>;
  /** The last STDERR_TAIL_LINES lines of its stderr, Node's warnings and stack frames left out. */
  stderrTail: () => readonly string[];
};

// ---------------------------------------------------------------------------
// Restarts

/** How many quick deaths in a row a child has had, counting the one that just ended a run of `ranMs`. */
export function failuresAfter(previous: number, ranMs: number, policy: RestartPolicy): number {
  return ranMs >= policy.healthyAfterMs ? 1 : previous + 1;
}

/** The wait before a restart after `failures` quick deaths in a row: baseMs, doubled for each death after the first, at most capMs. */
export function restartDelayMs(failures: number, policy: RestartPolicy): number {
  const doublings = Math.min(Math.max(0, failures - 1), 30);
  return Math.min(policy.capMs, policy.baseMs * 2 ** doublings);
}

/** The backoff from NIGHT_SHIFT_RESTART_MS (default 1 s) and NIGHT_SHIFT_RESTART_CAP_MS (default 60 s). */
export function restartPolicyFromEnv(env: Env): RestartPolicy {
  return {
    baseMs: requirePositiveInteger(RESTART_ENV, readInteger(env, RESTART_ENV, DEFAULT_RESTART_MS)),
    capMs: requirePositiveInteger(RESTART_CAP_ENV, readInteger(env, RESTART_CAP_ENV, DEFAULT_RESTART_CAP_MS)),
    healthyAfterMs: HEALTHY_AFTER_MS,
  };
}

// ---------------------------------------------------------------------------
// Settings

/** The services' URLs on this machine, on consecutive ports from `basePort`, as services/start-all.ts gives them. */
export function serviceUrlsAt(basePort: number): ServiceUrls {
  return Object.fromEntries(SERVICE_NAMES.map((name, index) => [name, loopbackUrl(basePort + index)])) as ServiceUrls;
}

/**
 * `basePort` when it is a fixed port with room for every service after it.
 * Port 0 (a free port each time) is refused: a restarted service would get a
 * new URL that the other children do not know.
 */
export function requireFixedBasePort(basePort: number): number {
  const highest = HIGHEST_PORT - SERVICE_NAMES.length + 1;
  if (basePort < 1 || basePort > highest) {
    throw new RangeError(
      `SERVICES_BASE_PORT must be a fixed port from 1 to ${highest}, so a restarted service keeps its URL; got ${basePort}`,
    );
  }
  return basePort;
}

/**
 * `env` with INVENTORY_RESTOCK_BELOW at NIGHT_RESTOCK_BELOW when it does not
 * set it at all; a value it sets, a blank one included (no deliveries), is
 * passed through unchanged.
 */
export function withNightRestock(env: Env): Env {
  return env[RESTOCK_BELOW_ENV] === undefined ? { ...env, [RESTOCK_BELOW_ENV]: String(NIGHT_RESTOCK_BELOW) } : env;
}

/**
 * Settings from AFTERLIFE_LIVE (checked here, so a typo stops night-shift at
 * once), SHOP_DB, SERVICES_BASE_PORT, SERVICES_DATA_DIR, AFTERLIFE_TZ,
 * NIGHT_AT, INVENTORY_RESTOCK_BELOW and INVENTORY_DELIVERY_UNITS (checked here
 * too, as the services will read them, with withNightRestock's default),
 * NIGHT_CATCH_UP (checked here too, as the crew's scheduler will read it),
 * NIGHT_SHIFT_RESTART_MS, NIGHT_SHIFT_RESTART_CAP_MS and
 * NIGHT_SHIFT_STOP_GRACE_MS. Relative paths are taken from `root`.
 */
export function nightShiftConfigFromEnv(env: Env, root: string): NightShiftConfig {
  const basePort = requireFixedBasePort(readInteger(env, "SERVICES_BASE_PORT", DEFAULT_BASE_PORT));
  return {
    root,
    mode: modeOf(env),
    shopDb: resolve(root, readText(env, "SHOP_DB", DEFAULT_SHOP_DB)),
    servicesDataDir: resolve(root, readText(env, "SERVICES_DATA_DIR", DEFAULT_DATA_DIR)),
    basePort,
    urls: serviceUrlsAt(basePort),
    runsDir: join(root, RUNS_DIR),
    timeZone: afterlifeTimeZone(env),
    nightAtMs: nightAtMsFromEnv(env),
    restock: restockPolicyFromEnv(withNightRestock(env)),
    catchUp: readNightCatchUp(env),
    policy: restartPolicyFromEnv(env),
    graceMs: readInteger(env, STOP_GRACE_ENV, DEFAULT_STOP_GRACE_MS),
  };
}

/**
 * Every child's environment: ours, with the one shop database and the
 * services' URLs, deliveries on unless ours says otherwise (withNightRestock),
 * and without DROPPED_CHILD_ENV.
 */
export function childEnv(base: Env, config: NightShiftConfig): Env {
  const env: Env = {
    ...withNightRestock(base),
    ...shopEnv({ services: config.urls, dbPath: config.shopDb }),
    SERVICES_BASE_PORT: String(config.basePort),
    SERVICES_DATA_DIR: config.servicesDataDir,
  };
  for (const name of DROPPED_CHILD_ENV) {
    delete env[name];
  }
  return env;
}

/** Where a child's stdout and stderr go: `runs/<name>.log`. */
export function childLogPath(runsDir: string, name: string): string {
  return join(runsDir, `${name}.log`);
}

/**
 * The four children, in the order they start: the services (ready once all
 * four answer, and the others wait for that), the traffic, the outage
 * generator (whose stdout lines go to `onChaosLine`) and the crew's scheduler
 * (whose stdout lines go to `onCrewLine`, when it is given).
 */
export function nightShiftChildren(
  config: NightShiftConfig,
  env: Env,
  onChaosLine: (line: string) => void,
  onCrewLine?: (line: string) => void,
): ChildSpec[] {
  const shared = childEnv(env, config);
  const child = (name: string, label: string, script: string, extra: Partial<ChildSpec> = {}): ChildSpec => ({
    name,
    label,
    args: [join(config.root, script)],
    env: shared,
    cwd: config.root,
    ...extra,
  });
  return [
    child("services", "the services", join("services", "start-all.ts"), {
      ready: () => servicesAnswer(config.urls),
    }),
    child("traffic", "the traffic", join("chaos", "traffic.ts")),
    child("outage", "the outage generator", join("chaos", "outage.ts"), { onLine: onChaosLine }),
    child("crew", "the crew", join("crew", "scheduler.ts"), onCrewLine === undefined ? {} : { onLine: onCrewLine }),
  ];
}

// ---------------------------------------------------------------------------
// Words for the log

const TWO_TO_31 = 2 ** 31;
const TWO_TO_32 = 2 ** 32;

/**
 * An exit code as the program meant it. Windows reports a 32-bit exit code
 * unsigned, so a process ended with -1 (as Stop-Process ends one) reads
 * 4294967295; on Windows a code of 2^31 or more is shown signed.
 */
export function signedExitCode(code: number | null, platform: NodeJS.Platform = process.platform): number | null {
  return code !== null && platform === "win32" && code >= TWO_TO_31 && code < TWO_TO_32 ? code - TWO_TO_32 : code;
}

/** How a child ended: `exit code 1`, `signal SIGKILL`; on Windows a large exit code is shown signed. */
export function exitText(exit: ChildExit, platform: NodeJS.Platform = process.platform): string {
  if (exit.signal !== null) {
    return `signal ${exit.signal}`;
  }
  return exit.code === null ? "no exit status" : `exit code ${signedExitCode(exit.code, platform)}`;
}

/** Lines of a child's stderr that say nothing about why it died: Node's warnings, its stack frames, and blank lines. */
const STDERR_NOISE: readonly RegExp[] = [/ExperimentalWarning/, /^\(Use `node --trace-warnings/, /^\s+at\s/, /^\s*$/];

/** An error's first line: `Error: ...`, `RangeError [ERR_X]: ...`, `TypeError: ...`. */
const ERROR_LINE = /^\s*(?:[A-Z]\w*)?Error\b/;

/** Whether a stderr line is left out of a child's tail. */
export function isStderrNoise(line: string): boolean {
  return STDERR_NOISE.some((pattern) => pattern.test(line));
}

/**
 * Why a child died, from the tail of its stderr: the first error line, else
 * the last line; undefined when it said nothing. Cut to MAX_CAUSE_CHARS.
 */
export function deathCause(tail: readonly string[]): string | undefined {
  const line = (tail.find((candidate) => ERROR_LINE.test(candidate)) ?? tail.at(-1))?.trim();
  if (line === undefined || line === "") {
    return undefined;
  }
  return line.length > MAX_CAUSE_CHARS ? `${line.slice(0, MAX_CAUSE_CHARS - 3)}...` : line;
}

function tenths(value: number): number {
  return Math.round(value * 10) / 10;
}

/** A wait or a run time in words: `250 ms`, `1.5 s`, `45 min`. */
export function durationText(ms: number): string {
  if (ms < 1000) {
    return `${Math.round(ms)} ms`;
  }
  return ms < 60_000 ? `${tenths(ms / 1000)} s` : `${tenths(ms / 60_000)} min`;
}

/** The JSON object on `line`, or undefined when the line is anything else. */
export function parseJsonLine(line: string): LogEntry | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The night's log for a process that runs for days: each line goes to the
 * night its time belongs to (crew/night-window.ts, the window opening at
 * `nightAtMs`, as the scheduler's sweep cycles name theirs), in `dir`, its text
 * clock read in `timeZone`.
 */
export function nightShiftLog(dir: string, timeZone: string, nightAtMs: number, now: () => string = shopNow): ShiftLog {
  return (role, event, message, details) => {
    const at = now();
    nightLog({ night: requireNightOfTime(at, nightAtMs), dir, timeZone, now: () => at })(role, event, message, details);
  };
}

// ---------------------------------------------------------------------------
// The outage generator's lines in the night's log

/** One outage line as the night's log gets it. */
export type ChaosLine = { event: ChaosEvent; message: string; details: Record<string, unknown> };

type ChaosFacts = { entry: LogEntry; order: string; point: string; plan: string };

/** The fields of an outage line the night's log keeps, besides the crash point. */
const KEPT_DETAILS = [
  "outage",
  "order_id",
  "plan_hash",
  "attempt",
  "taken_order_id",
  "pid",
  "status",
  "kind",
  "duration_ms",
  "killed",
  "reason",
  "error",
] as const;

function isChaosEvent(value: unknown): value is ChaosEvent {
  return (CHAOS_EVENTS as readonly unknown[]).includes(value);
}

function textOf(value: unknown): string | undefined {
  if (typeof value === "number") {
    return String(value);
  }
  return typeof value === "string" && value !== "" ? value : undefined;
}

function pointOf(entry: LogEntry): string | undefined {
  const plan = entry.plan;
  return textOf(entry.point) ?? (isRecord(plan) ? textOf(plan.point) : undefined);
}

function searchLagOf(entry: LogEntry): number | undefined {
  const payments = entry.payments;
  return isRecord(payments) && typeof payments.search_lag_ms === "number" ? payments.search_lag_ms : undefined;
}

/** What else an outage will do, as the end of its outage_started line. */
function disruptionNote(disruption: unknown): string {
  if (!isRecord(disruption) || typeof disruption.durationMs !== "number") {
    return "";
  }
  const lasting = durationText(disruption.durationMs);
  if (disruption.kind === "payments-down") {
    return `; then the payment service goes down for ${lasting}`;
  }
  if (disruption.kind === "search-lag" && typeof disruption.searchLagMs === "number") {
    return `; then payment search falls ${durationText(disruption.searchLagMs)} behind for ${lasting}`;
  }
  return "";
}

function disruptionMessage(entry: LogEntry, plan: string): string {
  const lasting = typeof entry.duration_ms === "number" ? ` for ${durationText(entry.duration_ms)}` : "";
  if (entry.kind === "payments-down") {
    return `the payment service is down${lasting} (${plan})`;
  }
  const lag = searchLagOf(entry);
  return `payment search lags ${lag === undefined ? "further" : durationText(lag)} behind${lasting} (${plan})`;
}

function restoredMessage(entry: LogEntry, plan: string): string {
  const lag = searchLagOf(entry);
  const state = lag === undefined ? "up" : `up, search lag ${durationText(lag)}`;
  if (entry.plan_hash !== undefined) {
    return `the payment service is back: ${state} (${plan})`;
  }
  const reason = textOf(entry.reason);
  return `the payment service is ${state}${reason === undefined ? "" : ` (${reason})`}`;
}

function errorOf(entry: LogEntry): string {
  return textOf(entry.error) ?? "no error given";
}

/** How the worker of an outage that missed ended, from its line's exit code and signal. */
function workerExitOf(entry: LogEntry): string {
  const code = typeof entry.exit_code === "number" ? entry.exit_code : null;
  const signal = typeof entry.exit_signal === "string" ? (entry.exit_signal as NodeJS.Signals) : null;
  return exitText({ code, signal });
}

/** `: fetch failed`: the worker's own reason for ending before the kill, when its line carries one. */
function becauseOf(entry: LogEntry): string {
  const reason = textOf(entry.reason);
  return reason === undefined ? "" : `: ${reason}`;
}

function escapedMessage({ entry, order, point, plan }: ChaosFacts): string {
  const status = textOf(entry.status);
  if (status === "DONE" || status === "FAILED") {
    return `the outage missed: order ${order} finished (${status}) before the kill at ${point} (${plan})${becauseOf(entry)}`;
  }
  return `the outage missed: order ${order} is ${status ?? "gone"}, not stuck, after the outage at ${point} (${plan})${becauseOf(entry)}`;
}

/** An outage that tries another order: which order was taken first, which it tries now, and which attempt that is. */
function retriedMessage({ entry, order, point, plan }: ChaosFacts): string {
  const taken = textOf(entry.taken_order_id) ?? "(order unknown)";
  const attempt = textOf(entry.attempt);
  const which = attempt === undefined ? "" : `, attempt ${attempt}`;
  return `another legacy worker took order ${taken} first; the outage tries order ${order} instead${which}, to be SIGKILLed at ${point} (${plan})`;
}

function restoreFailedMessage(entry: LogEntry, plan: string): string {
  const which = entry.plan_hash === undefined ? (textOf(entry.reason) ?? "no outage named") : plan;
  return `could not put the payment service back (${which}): ${errorOf(entry)}`;
}

const CHAOS_MESSAGES: Readonly<Record<ChaosEvent, (facts: ChaosFacts) => string>> = {
  outage_started: ({ entry, order, point, plan }) =>
    `outage: a legacy worker takes order ${order}, to be SIGKILLed at ${point} (${plan})${disruptionNote(entry.disruption)}`,
  worker_killed: ({ entry, order, point, plan }) =>
    `SIGKILLed legacy worker ${textOf(entry.pid) ?? "(pid unknown)"} at ${point}, mid-job on order ${order} (${plan})`,
  order_stuck: ({ order, point, plan }) => `order ${order} is stuck in PROCESSING after the kill at ${point} (${plan})`,
  double_picked: ({ entry, order, plan }) =>
    `order ${order} was picked by two legacy workers at once; the other one ended it ${textOf(entry.status) ?? "(status unknown)"} (${plan})`,
  crash_point_not_reached: ({ entry, order, point, plan }) =>
    `the outage missed: the legacy worker on order ${order} exited (${workerExitOf(entry)}) before the kill at ${point} (${plan})${becauseOf(entry)}`,
  order_escaped: escapedMessage,
  outage_retried: retriedMessage,
  outage_failed: ({ entry, order, point, plan }) =>
    `the outage${entry.order_id === undefined ? "" : ` on order ${order}`} failed at ${point} (${plan}): ${errorOf(entry)}`,
  disruption_started: ({ entry, plan }) => disruptionMessage(entry, plan),
  disruption_failed: ({ entry, plan }) =>
    `could not disrupt the payment service (${textOf(entry.kind) ?? "unknown disruption"}, ${plan}): ${errorOf(entry)}`,
  payments_restored: ({ entry, plan }) => restoredMessage(entry, plan),
  payments_restore_failed: ({ entry, plan }) => restoreFailedMessage(entry, plan),
};

/** The source, every KEPT_DETAILS field the entry has, the crash point and the search lag, when known. */
function chaosDetails(entry: LogEntry, point: string | undefined): Record<string, unknown> {
  const details: Record<string, unknown> = { source: OUTAGE_NAME };
  for (const key of KEPT_DETAILS) {
    if (entry[key] !== undefined) {
      details[key] = entry[key];
    }
  }
  if (point !== undefined) {
    details.point = point;
  }
  const lag = searchLagOf(entry);
  if (lag !== undefined) {
    details.search_lag_ms = lag;
  }
  return details;
}

/**
 * Turns the outage generator's log entries into the night's log lines: every
 * one of CHAOS_EVENTS, each with a readable message and its order id, plan
 * hash and crash point; undefined for anything else. It remembers each plan's crash
 * point, so a line that does not carry it (order_stuck, say) still names it.
 */
export function chaosRouter(): (entry: LogEntry) => ChaosLine | undefined {
  const points = new Map<string, string>();
  return (entry) => {
    const { event } = entry;
    if (!isChaosEvent(event)) {
      return undefined;
    }
    const hash = textOf(entry.plan_hash);
    const point = pointOf(entry) ?? (hash === undefined ? undefined : points.get(hash));
    if (hash !== undefined && point !== undefined) {
      points.set(hash, point);
    }
    const facts: ChaosFacts = {
      entry,
      order: textOf(entry.order_id) ?? "(order unknown)",
      point: point ?? "an unknown crash point",
      plan: `plan ${hash === undefined ? "unknown" : hash.slice(0, 12)}`,
    };
    return { event, message: CHAOS_MESSAGES[event](facts), details: chaosDetails(entry, point) };
  };
}

/** Hands each stdout line of the outage generator that CHAOS_EVENTS names to the night's log, with role chaos. */
export function chaosLineHandler(shift: ShiftLog, route: (entry: LogEntry) => ChaosLine | undefined = chaosRouter()): (line: string) => void {
  return (line) => {
    const entry = parseJsonLine(line);
    const routed = entry === undefined ? undefined : route(entry);
    if (routed !== undefined) {
      shift(CHAOS_ROLE, routed.event, routed.message, routed.details);
    }
  };
}

// ---------------------------------------------------------------------------
// The crew's scheduler's lines in the night's log

/** The role the crew's scheduler's lines take in the night's log. */
export const SCHEDULER_ROLE = SCHEDULER_NAME;

/** One of the scheduler's lines as the night's log gets it. */
export type CrewLine = { event: string; message: string; details: Record<string, unknown> };

/** `fields` without the ones that are not set. */
function definedOnly(fields: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
}

/**
 * The scheduler's `night_skipped` line as the night's log gets it, its next
 * night's time read in `timeZone`:
 *
 *   the night of 2026-12-19 is skipped: its window had begun before the shift
 *   started (NIGHT_CATCH_UP=off); the next night runs at 06:15 IST
 *
 * The skipped night goes into the details as `skipped_night`, never as
 * `night`, which names the night the log line itself belongs to.
 */
export function skippedNightLine(entry: LogEntry, timeZone: string): CrewLine {
  const night = textOf(entry.night);
  const catchUp = textOf(entry.night_catch_up) ?? catchUpWord(false);
  const nextAt = textOf(entry.next_night_at);
  const when = nextAt === undefined ? "at the next NIGHT_AT" : `at ${zonedClockTime(nextAt, timeZone)}`;
  const message = `the night of ${night ?? "(night unknown)"} is skipped: its window had begun before the shift started (NIGHT_CATCH_UP=${catchUp}); the next night runs ${when}`;
  const details = definedOnly({
    source: SCHEDULER_NAME,
    skipped_night: night,
    night_catch_up: catchUp,
    next_night: textOf(entry.next_night),
    next_night_at: nextAt,
    first_run_at: textOf(entry.first_run_at),
  });
  return { event: NIGHT_SKIPPED_EVENT, message, details };
}

/**
 * Turns the crew's stdout entries into the night's log lines: the scheduler's
 * `night_skipped` (skippedNightLine); undefined for anything else, the crew's
 * own steps included, which write to the night's log themselves.
 */
export function crewRouter(timeZone: string): (entry: LogEntry) => CrewLine | undefined {
  return (entry) =>
    entry.service === SCHEDULER_NAME && entry.event === NIGHT_SKIPPED_EVENT ? skippedNightLine(entry, timeZone) : undefined;
}

/** Hands each stdout line of the crew that crewRouter routes to the night's log, with role scheduler. */
export function crewLineHandler(shift: ShiftLog, timeZone: string): (line: string) => void {
  const route = crewRouter(timeZone);
  return (line) => {
    const entry = parseJsonLine(line);
    const routed = entry === undefined ? undefined : route(entry);
    if (routed !== undefined) {
      shift(SCHEDULER_ROLE, routed.event, routed.message, routed.details);
    }
  };
}

// ---------------------------------------------------------------------------
// Child processes

export type StartOptions = {
  runsDir: string;
  platform: NodeJS.Platform;
  /** The start time to record, on the supervisor's clock. */
  nowMs: number;
};

function forEachLine(stream: Readable, onLine: (line: string) => void): void {
  createInterface({ input: stream, crlfDelay: Infinity }).on("line", onLine);
}

/**
 * Start `node <args>` for `spec`, appending every line it prints on stdout or
 * stderr to `runs/<name>.log` and handing each stdout line to `onLine`. Off
 * Windows the child leads a process group of its own, so killProcessTree
 * reaches what it starts.
 */
export function startChild(spec: ChildSpec, options: StartOptions): RunningChild {
  mkdirSync(options.runsDir, { recursive: true });
  const logPath = childLogPath(options.runsDir, spec.name);
  const append = (line: string): void => {
    appendFileSync(logPath, `${line}\n`);
  };
  const child = spawn(process.execPath, [...spec.args], {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: options.platform !== "win32",
  });
  forEachLine(child.stdout, (line) => {
    append(line);
    try {
      spec.onLine?.(line);
    } catch (error) {
      append(`night-shift could not pass on the line above: ${errorMessage(error)}`);
    }
  });
  const tail: string[] = [];
  forEachLine(child.stderr, (line) => {
    append(line);
    if (!isStderrNoise(line)) {
      tail.push(line);
      tail.splice(0, Math.max(0, tail.length - STDERR_TAIL_LINES));
    }
  });
  const exited = new Promise<ChildExit>((resolveExit) => {
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => resolveExit({ code, signal }));
    // `on`, not `once`: a second error event with no listener would end night-shift.
    child.on("error", (error) => {
      append(`night-shift: ${spec.name}: ${error.message}`);
      tail.push(`Error: ${error.message}`);
      if (child.pid === undefined) {
        // It never started, so it will never close.
        resolveExit({ code: null, signal: null });
      }
    });
  });
  return { spec, child, pid: child.pid, startedAtMs: options.nowMs, exited, stderrTail: () => [...tail] };
}

/**
 * How a child is asked to stop before it is killed: SIGTERM, which it handles.
 * None on Windows, where Node ends a process outright for any signal; there a
 * child sharing the console has had the Ctrl+C already.
 */
export function politeStopSignal(platform: NodeJS.Platform): NodeJS.Signals | undefined {
  return platform === "win32" ? undefined : "SIGTERM";
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

/**
 * Kill `child` and every process it started, the way a pulled plug would: on
 * Windows with `taskkill /T /F` (what Node's SIGKILL is there, for the whole
 * tree), elsewhere with SIGKILL to its process group, which startChild made.
 * The child itself is sent SIGKILL as well, in case either failed.
 */
export async function killProcessTree(
  child: ChildProcess,
  platform: NodeJS.Platform = process.platform,
  exec: Exec = execCommand,
): Promise<void> {
  const pid = child.pid;
  if (pid !== undefined && platform === "win32" && isRunning(child)) {
    await exec("taskkill", ["/pid", String(pid), "/T", "/F"]).catch(() => undefined);
  }
  if (pid !== undefined && platform !== "win32") {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // ESRCH: nothing is left in the group.
    }
  }
  child.kill("SIGKILL");
}

// ---------------------------------------------------------------------------
// Waiting for the services

async function answersHealth(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    await response.text();
    return response.ok;
  } catch {
    return false;
  }
}

/** Whether every service answers `GET /health` with 200. */
export async function servicesAnswer(urls: ServiceUrls): Promise<boolean> {
  const answers = await Promise.all(Object.values(urls).map((url) => answersHealth(url)));
  return answers.every((answer) => answer);
}

// ---------------------------------------------------------------------------
// The service ports, before anything starts

/** A port that cannot be bound, or that fetch refuses to connect to, and why. */
export type PortProblem = { port: number; code: string; message: string };

/** The code of a PortProblem for a port fetch refuses to connect to (FETCH_BAD_PORTS in services/kit/http.ts). */
export const BAD_PORT_CODE = "BAD_PORT";

/** The problem with a port fetch refuses to connect to: binding it would work, but nothing could reach a service there. */
export function badPortProblem(port: number): PortProblem {
  return { port, code: BAD_PORT_CODE, message: "fetch refuses to connect to it: it is a bad port in the Fetch standard" };
}

/** The four service ports from `basePort`, in services/start-all.ts's order. */
export function servicePorts(basePort: number): number[] {
  return SERVICE_NAMES.map((_name, index) => basePort + index);
}

/** Bind `port` on `host` and close it again: undefined when that worked, else why it did not. */
export function tryBind(port: number, host: string = HOST): Promise<PortProblem | undefined> {
  return new Promise((resolveBind) => {
    const server = createServer();
    server.once("error", (error: NodeJS.ErrnoException) => {
      resolveBind({ port, code: error.code ?? "UNKNOWN", message: error.message });
    });
    server.listen(port, host, () => {
      server.close(() => resolveBind(undefined));
    });
  });
}

/**
 * The first of `ports` that fetch refuses to connect to, before any is bound;
 * else the first that cannot be bound on 127.0.0.1, tried in order; undefined
 * when all of them can be used.
 */
export async function firstPortProblem(ports: readonly number[]): Promise<PortProblem | undefined> {
  const bad = ports.find(isFetchBadPort);
  if (bad !== undefined) {
    return badPortProblem(bad);
  }
  for (const port of ports) {
    const problem = await tryBind(port);
    if (problem !== undefined) {
      return problem;
    }
  }
  return undefined;
}

/** One plain message: the port, the error, and the fix, SERVICES_BASE_PORT; on Windows, for EACCES, where to see the reserved ports. */
export function portProblemMessage(problem: PortProblem, platform: NodeJS.Platform = process.platform): string {
  const what =
    problem.code === BAD_PORT_CODE
      ? `the services need port ${problem.port} on ${HOST}, which fetch refuses to connect to (a bad port in the Fetch standard), so nothing in the shop could reach a service there.`
      : `the services need port ${problem.port} on ${HOST}, and binding it failed with ${problem.code} (${problem.message}).`;
  const sentences = [
    `night-shift cannot start: ${what}`,
    "Set SERVICES_BASE_PORT to a port where it and the three after it are free, for example SERVICES_BASE_PORT=5100.",
  ];
  if (problem.code === "EADDRINUSE") {
    sentences.push("Another program, or another night-shift, is listening there.");
  }
  if (problem.code === "EACCES" && platform === "win32") {
    sentences.push(`Windows reserves some port ranges for itself; \`${WINDOWS_EXCLUDED_PORTS_COMMAND}\` lists them.`);
  }
  return sentences.join(" ");
}

/** The message to exit with when one of the four service ports from `basePort` is refused by fetch or cannot be bound; undefined when all can be used. */
export async function checkServicePorts(basePort: number, platform: NodeJS.Platform = process.platform): Promise<string | undefined> {
  const problem = await firstPortProblem(servicePorts(basePort));
  return problem === undefined ? undefined : portProblemMessage(problem, platform);
}

// ---------------------------------------------------------------------------
// Supervision

export type NightShiftOptions = {
  /** Started in this order, stopped in the reverse order. */
  children: readonly ChildSpec[];
  runsDir: string;
  policy: RestartPolicy;
  /** How long a child asked to stop has before it is killed. */
  graceMs: number;
  /** Stops the night shift: nothing is restarted any more, and every child is stopped. */
  signal: AbortSignal;
  /** Cuts the stop short: every child still running is killed at once. */
  force?: AbortSignal;
  /** The night's log: each death and restart. */
  shift: ShiftLog;
  /** Night-shift's own JSON lines. Default: stdout. */
  log?: Logger;
  /** Times runs and backoff waits. Default: the real clock. */
  clock?: LoopClock;
  platform?: NodeJS.Platform;
  /** Runs taskkill on Windows. */
  exec?: Exec;
  /** How often a child that is not ready is asked again. Default DEFAULT_READY_POLL_MS. */
  readyPollMs?: number;
  /** How often the night's log hears that night-shift is still waiting for a child. Default DEFAULT_WAIT_REPORT_MS, a minute. */
  waitReportMs?: number;
};

/** How many times each child was started. */
export type NightShiftSummary = { starts: Record<string, number> };

type Supervision = {
  runsDir: string;
  policy: RestartPolicy;
  graceMs: number;
  signal: AbortSignal;
  force: AbortSignal | undefined;
  shift: ShiftLog;
  log: Logger;
  clock: LoopClock;
  platform: NodeJS.Platform;
  exec: Exec;
  readyPollMs: number;
  waitReportMs: number;
  running: Map<string, RunningChild>;
  starts: Map<string, number>;
  /** Each child's last death: how it ended, and why. */
  lastDeaths: Map<string, { exit: string; cause: string | undefined }>;
};

/** One of night-shift's own JSON lines. */
function ownLine(event: string, fields: LogEntry): LogEntry {
  return { service: NIGHT_SHIFT_NAME, event, ...fields };
}

function launch(spec: ChildSpec, sup: Supervision): RunningChild {
  const running = startChild(spec, { runsDir: sup.runsDir, platform: sup.platform, nowMs: sup.clock.now() });
  const starts = (sup.starts.get(spec.name) ?? 0) + 1;
  sup.starts.set(spec.name, starts);
  sup.running.set(spec.name, running);
  sup.log(ownLine("child_started", { child: spec.name, pid: running.pid, start: starts }));
  if (starts > 1) {
    const restarts = starts - 1;
    const pid = running.pid ?? "unknown";
    sup.shift(NIGHT_SHIFT_ROLE, "child_restarted", `restarted ${spec.label} (pid ${pid}); restart ${restarts}`, {
      child: spec.name,
      pid: running.pid,
      restarts,
    });
  }
  return running;
}

/** The death line's words: how the child ended, after how long, why (when its stderr says), and when it starts again. */
export function deathMessage(label: string, exit: string, ranMs: number, cause: string | undefined, delayMs: number): string {
  const why = cause === undefined ? "" : `: ${cause}`;
  return `${label} died (${exit}) after ${durationText(ranMs)}${why}; starting it again in ${durationText(delayMs)}`;
}

function logDeath(running: RunningChild, exit: ChildExit, ranMs: number, delayMs: number, sup: Supervision): void {
  const { spec } = running;
  const cause = deathCause(running.stderrTail());
  const ended = exitText(exit, sup.platform);
  const fields = {
    child: spec.name,
    pid: running.pid,
    exit_code: signedExitCode(exit.code, sup.platform),
    exit_signal: exit.signal,
    ran_ms: ranMs,
    restart_in_ms: delayMs,
    ...(cause === undefined ? {} : { cause }),
  };
  sup.lastDeaths.set(spec.name, { exit: ended, cause });
  sup.log(ownLine("child_died", fields));
  sup.shift(NIGHT_SHIFT_ROLE, "child_died", deathMessage(spec.label, ended, ranMs, cause, delayMs), fields);
}

/** Run `spec`, and start it again after every death, until the night shift stops. */
async function superviseChild(spec: ChildSpec, sup: Supervision): Promise<void> {
  let failures = 0;
  while (!sup.signal.aborted) {
    const running = launch(spec, sup);
    const exit = await running.exited;
    sup.running.delete(spec.name);
    if (sup.signal.aborted) {
      return;
    }
    const ranMs = sup.clock.now() - running.startedAtMs;
    failures = failuresAfter(failures, ranMs, sup.policy);
    const delayMs = restartDelayMs(failures, sup.policy);
    logDeath(running, exit, ranMs, delayMs, sup);
    if (!(await sup.clock.sleep(delayMs, sup.signal))) {
      return;
    }
  }
}

/** Whether the child exits within the grace time; false when the time ran out or the stop was forced. */
async function exitsWithin(running: RunningChild, sup: Supervision): Promise<boolean> {
  const exited = new AbortController();
  const signal = sup.force === undefined ? exited.signal : AbortSignal.any([exited.signal, sup.force]);
  const done = running.exited.then(() => {
    exited.abort();
    return true;
  });
  const waited = sup.clock.sleep(sup.graceMs, signal).then(() => false);
  return await Promise.race([done, waited]);
}

/** Ask the child to stop, give it the grace time, then kill it and whatever it left behind. */
async function stopChild(running: RunningChild, sup: Supervision): Promise<void> {
  const polite = politeStopSignal(sup.platform);
  if (polite !== undefined) {
    running.child.kill(polite);
  }
  if (!(await exitsWithin(running, sup))) {
    sup.log(ownLine("child_killed", { child: running.spec.name, pid: running.pid, grace_ms: sup.graceMs }));
  }
  await killProcessTree(running.child, sup.platform, sup.exec);
  await running.exited;
}

async function stopAll(children: readonly ChildSpec[], sup: Supervision): Promise<void> {
  for (const spec of [...children].reverse()) {
    const running = sup.running.get(spec.name);
    if (running !== undefined) {
      await stopChild(running, sup);
    }
  }
}

async function isReady(spec: ChildSpec, sup: Supervision): Promise<boolean> {
  try {
    return (await spec.ready?.()) ?? true;
  } catch (error) {
    sup.log(ownLine("child_ready_check_failed", { child: spec.name, error: errorMessage(error) }));
    return false;
  }
}

/** The still-waiting line's words, with the child's last death and its cause when it has died. */
export function stillWaitingMessage(label: string, waitedMs: number, death: { exit: string; cause: string | undefined } | undefined): string {
  const last = death === undefined ? "it has not died" : `its last death: ${death.cause ?? "no error on its stderr"} (${death.exit})`;
  return `still waiting for ${label} after ${durationText(waitedMs)}, before starting the others; ${last}`;
}

/**
 * Ask the child whether it is ready until it says yes, however long that takes,
 * or until the night shift stops. The night's log hears when the wait starts,
 * and every `waitReportMs` after that, with the child's last death's cause.
 */
async function awaitReady(spec: ChildSpec, sup: Supervision): Promise<void> {
  if (spec.ready === undefined) {
    return;
  }
  const startedAt = sup.clock.now();
  let reports = 0;
  sup.shift(NIGHT_SHIFT_ROLE, "child_waiting", `waiting for ${spec.label} to answer before starting the others`, { child: spec.name });
  while (!sup.signal.aborted) {
    if (await isReady(spec, sup)) {
      const waitedMs = sup.clock.now() - startedAt;
      sup.log(ownLine("child_ready", { child: spec.name, waited_ms: waitedMs }));
      if (reports > 0) {
        sup.shift(NIGHT_SHIFT_ROLE, "child_ready", `${spec.label}: ready after ${durationText(waitedMs)}; starting the others`, {
          child: spec.name,
          waited_ms: waitedMs,
        });
      }
      return;
    }
    const waitedMs = sup.clock.now() - startedAt;
    if (waitedMs >= (reports + 1) * sup.waitReportMs) {
      reports += 1;
      const death = sup.lastDeaths.get(spec.name);
      sup.shift(NIGHT_SHIFT_ROLE, "child_still_waiting", stillWaitingMessage(spec.label, waitedMs, death), {
        child: spec.name,
        waited_ms: waitedMs,
        starts: sup.starts.get(spec.name) ?? 0,
        ...(death?.cause === undefined ? {} : { cause: death.cause }),
      });
    }
    if (!(await sup.clock.sleep(sup.readyPollMs, sup.signal))) {
      return;
    }
  }
}

function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolveAbort) => {
    signal.addEventListener("abort", () => resolveAbort(), { once: true });
  });
}

/**
 * Start every child in order, each only once the one before it is ready, keep
 * them running (restarting any that dies, after the policy's backoff) until
 * the signal aborts, then stop them in reverse order. A signal that aborts
 * while night-shift waits for a child starts nothing more. Resolves once every
 * child has exited.
 */
export async function runNightShift(options: NightShiftOptions): Promise<NightShiftSummary> {
  const sup: Supervision = {
    runsDir: options.runsDir,
    policy: options.policy,
    graceMs: options.graceMs,
    signal: options.signal,
    force: options.force,
    shift: options.shift,
    log: options.log ?? logLine,
    clock: options.clock ?? systemLoopClock,
    platform: options.platform ?? process.platform,
    exec: options.exec ?? execCommand,
    readyPollMs: options.readyPollMs ?? DEFAULT_READY_POLL_MS,
    waitReportMs: options.waitReportMs ?? DEFAULT_WAIT_REPORT_MS,
    running: new Map(),
    starts: new Map(),
    lastDeaths: new Map(),
  };
  const supervisors: Promise<void>[] = [];
  for (const spec of options.children) {
    if (sup.signal.aborted) {
      break;
    }
    supervisors.push(
      superviseChild(spec, sup).catch((error: unknown) => {
        sup.log(ownLine("child_supervision_failed", { child: spec.name, error: errorMessage(error) }));
      }),
    );
    await awaitReady(spec, sup);
  }
  await untilAborted(sup.signal);
  sup.log(ownLine("night_shift_stopping", { running: [...sup.running.keys()] }));
  await stopAll(options.children, sup);
  await Promise.all(supervisors);
  return { starts: Object.fromEntries(sup.starts) };
}

// ---------------------------------------------------------------------------
// The script

/** Night-shift's first JSON line: how the crew runs, where every log is, the warehouse's deliveries (null when off) and NIGHT_CATCH_UP. */
export function startedLine(config: NightShiftConfig, children: readonly ChildSpec[]): LogEntry {
  const paths = nightLogPaths(config.runsDir);
  return ownLine("night_shift_started", {
    mode: config.mode,
    night_log: paths.text,
    night_events: paths.json,
    child_logs: Object.fromEntries(children.map((child) => [child.name, childLogPath(config.runsDir, child.name)])),
    shop_db: config.shopDb,
    services: config.urls,
    restock: config.restock ?? null,
    night_catch_up: catchUpWord(config.catchUp),
  });
}

/** The night's log line that opens a night shift. */
export function startMessage(mode: NightMode, children: readonly ChildSpec[]): string {
  const labels = children.map((child) => child.label);
  const named = labels.length < 2 ? labels.join("") : `${labels.slice(0, -1).join(", ")} and ${labels.at(-1)}`;
  return `the night shift starts, ${mode}: ${named}; each one's output goes to runs/<name>.log`;
}

async function main(): Promise<void> {
  const env = process.env;
  const config = nightShiftConfigFromEnv(env, ROOT);
  const ports = await checkServicePorts(config.basePort);
  if (ports !== undefined) {
    process.stderr.write(`${ports}\n`);
    logLine(ownLine("night_shift_failed", { error: ports, ports: servicePorts(config.basePort) }));
    process.exitCode = PORTS_EXIT_CODE;
    return;
  }
  const shift = nightShiftLog(config.runsDir, config.timeZone, config.nightAtMs);
  const children = nightShiftChildren(config, env, chaosLineHandler(shift), crewLineHandler(shift, config.timeZone));
  const stop = new AbortController();
  const force = new AbortController();
  const onSignal = (): void => {
    if (stop.signal.aborted) {
      force.abort();
    } else {
      stop.abort();
    }
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  logLine(startedLine(config, children));
  shift(NIGHT_SHIFT_ROLE, "night_shift_started", startMessage(config.mode, children), { mode: config.mode });
  const summary = await runNightShift({
    children,
    runsDir: config.runsDir,
    policy: config.policy,
    graceMs: config.graceMs,
    signal: stop.signal,
    force: force.signal,
    shift,
  });
  shift(NIGHT_SHIFT_ROLE, "night_shift_stopped", "the night shift stopped every child", { starts: summary.starts });
  logLine(ownLine("night_shift_stopped", summary));
}

if (isMainModule(import.meta.url)) {
  try {
    await main();
  } catch (error) {
    logLine(ownLine("night_shift_failed", { error: errorMessage(error) }));
    process.exitCode = 1;
  }
}
