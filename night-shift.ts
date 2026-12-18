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
// the services' URLs. The services start first; the others start once all four
// services answer `GET /health`, or after READY_TIMEOUT_MS anyway.
//
// A child that dies is started again after a capped backoff:
// NIGHT_SHIFT_RESTART_MS (default 1 s), doubled for every quick death in a row,
// at most NIGHT_SHIFT_RESTART_CAP_MS (default 60 s). A child that ran for
// HEALTHY_AFTER_MS before it died starts the count again. Every death and
// restart is a line of the night's log (crew/log.ts, role night-shift). A crew
// killed mid-night resumes from its last checkpoint when it comes back.
//
// Every child's stdout and stderr are appended to `runs/<child>.log`, so
// nothing is lost. The outage generator's outage_started, worker_killed,
// order_stuck, double_picked, disruption_started and payments_restored lines
// also go to the night's log, with role chaos, a readable message, and the
// order id, plan hash and crash point in the details.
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
import { afterlifeTimeZone } from "./crew/clerk/time.ts";
import { modeOf, type NightMode } from "./crew/keyless.ts";
import { nightLog, nightLogPaths, RUNS_DIR } from "./crew/log.ts";
import { NIGHT_CRASH_ENV } from "./crew/night.ts";
import { execCommand, type Exec } from "./crew/surgeon/exec.ts";
import { errorMessage, isRecord, logLine, loopbackUrl, type LogEntry, type Logger } from "./services/kit/http.ts";
import { isMainModule, readInteger, readText, type Env } from "./services/kit/service.ts";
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
/** How long the other children wait for the services to answer before they start anyway. */
export const READY_TIMEOUT_MS = 30_000;
const HEALTH_POLL_MS = 200;
const HEALTH_TIMEOUT_MS = 2000;
const HIGHEST_PORT = 65_535;

/** The outage generator's lines that also go to the night's log, with role chaos. */
export const CHAOS_EVENTS = [
  "outage_started",
  "worker_killed",
  "order_stuck",
  "double_picked",
  "disruption_started",
  "payments_restored",
] as const;

export type ChaosEvent = (typeof CHAOS_EVENTS)[number];

/**
 * Variables no child gets: a crash plan would pause the night's own workers or
 * hold the crew after a step, and a child that inherits the test runner's
 * context talks to the runner instead of running.
 */
export const DROPPED_CHILD_ENV: readonly string[] = ["NODE_TEST_CONTEXT", CRASH_POINT_ENV, NIGHT_CRASH_ENV];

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
  /** Awaited after the child's first start, before the next child starts: true once it is ready, false when it gave up. */
  ready?: (signal: AbortSignal) => Promise<boolean>;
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
 * Settings from AFTERLIFE_LIVE (checked here, so a typo stops night-shift at
 * once), SHOP_DB, SERVICES_BASE_PORT, SERVICES_DATA_DIR, AFTERLIFE_TZ,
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
    policy: restartPolicyFromEnv(env),
    graceMs: readInteger(env, STOP_GRACE_ENV, DEFAULT_STOP_GRACE_MS),
  };
}

/** Every child's environment: ours, with the one shop database and the services' URLs, and without DROPPED_CHILD_ENV. */
export function childEnv(base: Env, config: NightShiftConfig): Env {
  const env: Env = {
    ...base,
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
 * four answer), the traffic, the outage generator (whose stdout lines go to
 * `onChaosLine`) and the crew's scheduler.
 */
export function nightShiftChildren(config: NightShiftConfig, env: Env, onChaosLine: (line: string) => void): ChildSpec[] {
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
      ready: (signal) => waitForServices(config.urls, { timeoutMs: READY_TIMEOUT_MS, signal }),
    }),
    child("traffic", "the traffic", join("chaos", "traffic.ts")),
    child("outage", "the outage generator", join("chaos", "outage.ts"), { onLine: onChaosLine }),
    child("crew", "the crew", join("crew", "scheduler.ts")),
  ];
}

// ---------------------------------------------------------------------------
// Words for the log

/** How a child ended: `exit code 1`, `signal SIGKILL`. */
export function exitText(exit: ChildExit): string {
  if (exit.signal !== null) {
    return `signal ${exit.signal}`;
  }
  return exit.code === null ? "no exit status" : `exit code ${exit.code}`;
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
 * night of its own time (its UTC date, as the scheduler's sweep cycle names
 * it), in `dir`, its text clock read in `timeZone`.
 */
export function nightShiftLog(dir: string, timeZone: string, now: () => string = shopNow): ShiftLog {
  return (role, event, message, details) => {
    const at = now();
    nightLog({ night: at.slice(0, 10), dir, timeZone, now: () => at })(role, event, message, details);
  };
}

// ---------------------------------------------------------------------------
// The outage generator's lines in the night's log

/** One outage line as the night's log gets it. */
export type ChaosLine = { event: ChaosEvent; message: string; details: Record<string, unknown> };

type ChaosFacts = { entry: LogEntry; order: string; point: string; plan: string };

/** The fields of an outage line the night's log keeps, besides the crash point. */
const KEPT_DETAILS = ["outage", "order_id", "plan_hash", "pid", "status", "kind", "duration_ms", "killed", "reason"] as const;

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

const CHAOS_MESSAGES: Readonly<Record<ChaosEvent, (facts: ChaosFacts) => string>> = {
  outage_started: ({ entry, order, point, plan }) =>
    `outage: a legacy worker takes order ${order}, to be SIGKILLed at ${point} (${plan})${disruptionNote(entry.disruption)}`,
  worker_killed: ({ entry, order, point, plan }) =>
    `SIGKILLed legacy worker ${textOf(entry.pid) ?? "(pid unknown)"} at ${point}, mid-job on order ${order} (${plan})`,
  order_stuck: ({ order, point, plan }) => `order ${order} is stuck in PROCESSING after the kill at ${point} (${plan})`,
  double_picked: ({ entry, order, plan }) =>
    `order ${order} was picked by two legacy workers at once; the other one ended it ${textOf(entry.status) ?? "(status unknown)"} (${plan})`,
  disruption_started: ({ entry, plan }) => disruptionMessage(entry, plan),
  payments_restored: ({ entry, plan }) => restoredMessage(entry, plan),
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
 * Turns the outage generator's log entries into the night's log lines: the
 * six CHAOS_EVENTS, each with a readable message and its order id, plan hash
 * and crash point; undefined for anything else. It remembers each plan's crash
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
  forEachLine(child.stderr, append);
  const exited = new Promise<ChildExit>((resolveExit) => {
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => resolveExit({ code, signal }));
    // `on`, not `once`: a second error event with no listener would end night-shift.
    child.on("error", (error) => {
      append(`night-shift: ${spec.name}: ${error.message}`);
      if (child.pid === undefined) {
        // It never started, so it will never close.
        resolveExit({ code: null, signal: null });
      }
    });
  });
  return { spec, child, pid: child.pid, startedAtMs: options.nowMs, exited };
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

export type ServicesWait = { timeoutMs: number; signal?: AbortSignal; clock?: LoopClock };

/** Ask every service for its health until all of them answer (true), or until `timeoutMs` has passed or the signal aborts (false). */
export async function waitForServices(urls: ServiceUrls, wait: ServicesWait): Promise<boolean> {
  const clock = wait.clock ?? systemLoopClock;
  const giveUpAt = clock.now() + wait.timeoutMs;
  while (!(await servicesAnswer(urls))) {
    if (clock.now() >= giveUpAt || !(await clock.sleep(HEALTH_POLL_MS, wait.signal))) {
      return false;
    }
  }
  return true;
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
  running: Map<string, RunningChild>;
  starts: Map<string, number>;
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

function logDeath(running: RunningChild, exit: ChildExit, ranMs: number, delayMs: number, sup: Supervision): void {
  const { spec } = running;
  const fields = {
    child: spec.name,
    pid: running.pid,
    exit_code: exit.code,
    exit_signal: exit.signal,
    ran_ms: ranMs,
    restart_in_ms: delayMs,
  };
  sup.log(ownLine("child_died", fields));
  const message = `${spec.label} died (${exitText(exit)}) after ${durationText(ranMs)}; starting it again in ${durationText(delayMs)}`;
  sup.shift(NIGHT_SHIFT_ROLE, "child_died", message, fields);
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

async function awaitReady(spec: ChildSpec, sup: Supervision): Promise<void> {
  if (spec.ready === undefined) {
    return;
  }
  try {
    const ready = await spec.ready(sup.signal);
    sup.log(ownLine(ready ? "child_ready" : "child_not_ready", { child: spec.name }));
  } catch (error) {
    sup.log(ownLine("child_not_ready", { child: spec.name, error: errorMessage(error) }));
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
 * Start every child in order, each after the one before it is ready, keep
 * them running (restarting any that dies, after the policy's backoff) until
 * the signal aborts, then stop them in reverse order. Resolves once every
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
    running: new Map(),
    starts: new Map(),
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

/** Night-shift's first JSON line: how the crew runs, and where every log is. */
export function startedLine(config: NightShiftConfig, children: readonly ChildSpec[]): LogEntry {
  const paths = nightLogPaths(config.runsDir);
  return ownLine("night_shift_started", {
    mode: config.mode,
    night_log: paths.text,
    night_events: paths.json,
    child_logs: Object.fromEntries(children.map((child) => [child.name, childLogPath(config.runsDir, child.name)])),
    shop_db: config.shopDb,
    services: config.urls,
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
  const shift = nightShiftLog(config.runsDir, config.timeZone);
  const children = nightShiftChildren(config, env, chaosLineHandler(shift));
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
