// The chaos harness: run a job in a child process, kill it with a real SIGKILL
// at an exact crash point, run the job's restart path, and return the evidence.
//
// The kill is `child.kill("SIGKILL")`. On Linux that is the signal itself; on
// Windows Node ends the process with TerminateProcess. Either way the job runs
// no further line. Nothing here needs POSIX-only signals or process groups: the
// job is one process spawned straight from the Node binary, with no shell in
// between, so killing it leaves nothing behind.

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import type { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { errorMessage, logLine, type LogEntry, type Logger } from "../services/kit/http.ts";
import type { Env } from "../services/kit/service.ts";
import type { ServiceUrls } from "../services/start-all.ts";
import { createServiceClients, type ServiceClients } from "../shop/clients.ts";
import { openShopDb } from "../shop/db.ts";
import {
  CRASH_POINT_ENV,
  encodePlan,
  HOLD_POINTS,
  holdToken,
  isHoldPoint,
  parseMarker,
  planHash,
  type CrashPlan,
} from "./crashpoints.ts";
import { takeSnapshot, type Snapshot } from "./snapshot.ts";

/** Names the harness in its log lines. */
export const HARNESS_NAME = "chaos-harness";

/** How long to wait for the job to reach its crash point. */
export const DEFAULT_TIMEOUT_MS = 30_000;

const POLL_MS = 20;
const STDERR_TAIL_CHARS = 4096;

/** What a job acts on: one order, the services, and the shop database. */
export type JobRun = { orderId: string; services: ServiceUrls; dbPath: string };

/** How a child process runs a job: Node's arguments (the runner script first) and its settings. */
export type JobCommand = { args: string[]; env: Env };

/** What a job's restart path gets: the run, its plan, an open shop database and clients. */
export type RestartRun = JobRun & {
  plan: CrashPlan;
  db: DatabaseSync;
  clients: ServiceClients;
  log: Logger;
};

/** A job the harness can run, kill and restart. */
export type CrashJob = {
  /** e.g. `legacy`. */
  name: string;
  command(run: JobRun): JobCommand;
  /** What happens after the process died, e.g. requeue the order and run the worker once. */
  restart(run: RestartRun): Promise<void>;
};

export type RunWithCrashOptions = JobRun & {
  job: CrashJob;
  plan: CrashPlan;
  /** Defaults to DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Gets the harness's log lines and the restart path's. Defaults to one JSON line on stdout. */
  log?: Logger;
};

export type ChildExit = { code: number | null; signal: NodeJS.Signals | null };

/** What `runToCrashPoint` needs: how to start the job, its plan, and the services that may hold its reply. */
export type CrashPointRun = {
  command: JobCommand;
  plan: CrashPlan;
  services: ServiceUrls;
  /** Defaults to DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
};

/** The events a job logs when it is done with its order: it finished it, or found it taken and left it alone. */
export const JOB_OUTCOME_EVENTS: readonly string[] = ["order_finished", "order_skipped"];

/** A job's own line about how it was done with its order, such as the legacy worker's `order_finished`. */
export type JobOutcomeLine = { event: string; status: string | null; error?: string };

/** How a job run to its crash point ended. */
export type CrashPointKill = {
  /** Whether the job reached the crash point and was killed there; false when it exited first. */
  killed: boolean;
  exit: ChildExit;
  pid: number | undefined;
  /** The end of what the job wrote to stderr. */
  stderr: string;
  /** The job's last outcome line on stdout, when it printed one: why it ended before the crash point. */
  outcome?: JobOutcomeLine;
};

export type CrashRun = {
  plan: CrashPlan;
  planHash: string;
  /** Whether the job reached the crash point and was killed there; false when it exited first. */
  killed: boolean;
  exit: ChildExit;
  /** The end of what the job wrote to stderr. */
  stderr: string;
  /** The evidence the kill left behind, before the restart path ran. */
  atKill: Snapshot;
  /** The evidence after the restart path ran. */
  snapshot: Snapshot;
};

/** A reply a service is holding under a token. */
export type HeldReply = { url: string; token: string };

/** A spawned job and what it has said so far. */
type RunningJob = {
  child: ChildProcess;
  exited: Promise<ChildExit>;
  /** Resolves when the job prints the marker for the plan's point. */
  marker: Promise<void>;
  stderr: () => string;
  /** The last outcome line the job printed so far. */
  outcome: () => JobOutcomeLine | undefined;
};

// ---------------------------------------------------------------------------
// Held replies

async function adminCall(url: string, path: string, body?: unknown): Promise<unknown> {
  const init: RequestInit | undefined =
    body === undefined
      ? undefined
      : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
  const response = await fetch(`${url}${path}`, init);
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${path} on ${url} answered ${response.status}: ${text}`);
  }
  return JSON.parse(text);
}

/** Tokens of the replies the service at `url` is holding. */
export async function heldTokens(url: string): Promise<string[]> {
  return ((await adminCall(url, "/admin/held")) as { tokens: string[] }).tokens;
}

/** Let the replies held under `token` go. Resolves whether any was still waiting. */
export async function releaseHeld(url: string, token: string): Promise<boolean> {
  return ((await adminCall(url, "/admin/release", { token })) as { released: boolean }).released;
}

/** The service holding the job's reply at a `*-before-ack` point, and its token; undefined elsewhere. */
export function heldReplyFor(plan: CrashPlan, services: ServiceUrls): HeldReply | undefined {
  return isHoldPoint(plan.point)
    ? { url: services[HOLD_POINTS[plan.point]], token: holdToken(plan) }
    : undefined;
}

// ---------------------------------------------------------------------------
// The child process

/**
 * The job's environment: ours, the job's settings and the plan. A child that
 * inherits NODE_TEST_CONTEXT talks to the test runner instead of running, so
 * that is dropped.
 */
export function childEnv(base: Env, command: JobCommand, plan: CrashPlan): Env {
  const env: Env = { ...base, ...command.env, [CRASH_POINT_ENV]: encodePlan(plan) };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

/** How the child ended, once it has exited and its output pipes are drained. */
function exitOf(child: ChildProcess): Promise<ChildExit> {
  return new Promise((resolveExit, rejectExit) => {
    child.once("close", (code: number | null, signal: NodeJS.Signals | null) => resolveExit({ code, signal }));
    // `on`, not `once`: a second error event with no listener would crash the harness.
    child.on("error", rejectExit);
  });
}

/** The outcome line on `line` (see JOB_OUTCOME_EVENTS), or undefined for any other line. */
export function parseOutcomeLine(line: string): JobOutcomeLine | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { event, status, error } = value as LogEntry;
  if (typeof event !== "string" || !JOB_OUTCOME_EVENTS.includes(event)) {
    return undefined;
  }
  const outcome: JobOutcomeLine = { event, status: typeof status === "string" ? status : null };
  return typeof error === "string" && error !== "" ? { ...outcome, error } : outcome;
}

/**
 * Reads every line of `stdout`, so the job never blocks on a full pipe: the
 * marker resolves when it prints the marker for `point` from process `pid`,
 * and `outcome` is its last outcome line so far.
 */
function watchStdout(
  stdout: Readable,
  point: string,
  pid: number | undefined,
): { marker: Promise<void>; outcome: () => JobOutcomeLine | undefined } {
  let outcome: JobOutcomeLine | undefined;
  const marker = new Promise<void>((resolveSeen) => {
    createInterface({ input: stdout, crlfDelay: Infinity }).on("line", (line) => {
      const seen = parseMarker(line);
      if (seen?.crashpoint === point && seen.pid === pid) {
        resolveSeen();
      }
      outcome = parseOutcomeLine(line) ?? outcome;
    });
  });
  return { marker, outcome: () => outcome };
}

/** The last STDERR_TAIL_CHARS characters `stream` produced. */
function tailOf(stream: Readable): () => string {
  let tail = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    tail = (tail + chunk).slice(-STDERR_TAIL_CHARS);
  });
  return () => tail;
}

function startJob(command: JobCommand, plan: CrashPlan): RunningJob {
  const child = spawn(process.execPath, command.args, {
    env: childEnv(process.env, command, plan),
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const stdout = watchStdout(child.stdout, plan.point, child.pid);
  return {
    child,
    exited: exitOf(child),
    marker: stdout.marker,
    stderr: tailOf(child.stderr),
    outcome: stdout.outcome,
  };
}

// ---------------------------------------------------------------------------
// Waiting for the crash point, and the kill

async function heldSeen(held: HeldReply, stop: AbortSignal): Promise<void> {
  while (!(await heldTokens(held.url)).includes(held.token)) {
    await delay(POLL_MS, undefined, { signal: stop });
  }
}

function timeoutAfter(ms: number, stop: AbortSignal): Promise<never> {
  return delay(ms, undefined, { signal: stop }).then(() => {
    throw new Error(`the job did not reach its crash point within ${ms} ms`);
  });
}

/** True once the job is at its crash point, false when it exited first. Throws after `timeoutMs`. */
async function arrival(job: RunningJob, held: HeldReply | undefined, timeoutMs: number): Promise<boolean> {
  const stop = new AbortController();
  const reached = held === undefined ? job.marker : heldSeen(held, stop.signal);
  try {
    return await Promise.race([
      reached.then(() => true),
      job.exited.then(() => false),
      timeoutAfter(timeoutMs, stop.signal),
    ]);
  } finally {
    stop.abort();
  }
}

/**
 * SIGKILL the job, wait for it to exit, then release any reply held for it.
 * Releasing only after the exit means the job can never hear back.
 */
async function killJob(job: RunningJob, held: HeldReply | undefined): Promise<ChildExit> {
  job.child.kill("SIGKILL");
  const exit = await job.exited;
  if (held !== undefined) {
    await releaseHeld(held.url, held.token);
  }
  return exit;
}

/** Kill the job whatever state it is in, then throw `error` with the end of its stderr. */
async function abandon(job: RunningJob, held: HeldReply | undefined, error: unknown): Promise<never> {
  await killJob(job, held).catch(() => undefined);
  const stderr = job.stderr();
  const message = stderr === "" ? errorMessage(error) : `${errorMessage(error)}; stderr: ${stderr}`;
  throw new Error(message, { cause: error });
}

/** Wait for the crash point and kill the job there. On a timeout or failure, kill it anyway and throw. */
async function killAtCrashPoint(
  job: RunningJob,
  held: HeldReply | undefined,
  timeoutMs: number,
): Promise<{ killed: boolean; exit: ChildExit }> {
  const reached = await arrival(job, held, timeoutMs).catch((error: unknown) =>
    abandon(job, held, error),
  );
  return reached
    ? { killed: true, exit: await killJob(job, held) }
    : { killed: false, exit: await job.exited };
}

/**
 * Spawn the job under `plan`, wait for its crash point (the marker, or the
 * service holding its reply), SIGKILL it there and release any held reply.
 * When it does not get there within the timeout it is killed anyway and this
 * throws. Nothing is restarted: what the kill left behind stays as it is.
 */
export async function runToCrashPoint(run: CrashPointRun): Promise<CrashPointKill> {
  const held = heldReplyFor(run.plan, run.services);
  const job = startJob(run.command, run.plan);
  const { killed, exit } = await killAtCrashPoint(job, held, run.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const outcome = job.outcome();
  return { killed, exit, pid: job.child.pid, stderr: job.stderr(), ...(outcome === undefined ? {} : { outcome }) };
}

// ---------------------------------------------------------------------------
// Restart and evidence

async function restartAndSnapshot(
  options: RunWithCrashOptions,
  log: Logger,
): Promise<{ atKill: Snapshot; snapshot: Snapshot }> {
  const { orderId, services, dbPath, job, plan } = options;
  const db = openShopDb(dbPath);
  try {
    const clients = createServiceClients(services);
    const atKill = await takeSnapshot(orderId, db, clients);
    await job.restart({ orderId, services, dbPath, plan, db, clients, log });
    return { atKill, snapshot: await takeSnapshot(orderId, db, clients) };
  } finally {
    db.close();
  }
}

function logEntry(options: RunWithCrashOptions, event: string, extra: LogEntry): LogEntry {
  return { service: HARNESS_NAME, event, job: options.job.name, order_id: options.orderId, ...extra };
}

/**
 * Run `job` on `orderId` in a child process, SIGKILL it at the plan's crash
 * point, run the job's restart path, and return the evidence from before and
 * after the restart. The plan and its hash are logged before the run and
 * again with the kill, so every kill can be audited.
 */
export async function runWithCrash(options: RunWithCrashOptions): Promise<CrashRun> {
  const { orderId, services, dbPath, job, plan } = options;
  const log = options.log ?? logLine;
  const hash = planHash(plan);
  log(logEntry(options, "crash_planned", { plan, plan_hash: hash }));

  const command = job.command({ orderId, services, dbPath });
  const crash = await runToCrashPoint({ command, plan, services, timeoutMs: options.timeoutMs });
  log(
    logEntry(options, crash.killed ? "crash_killed" : "crash_point_not_reached", {
      point: plan.point,
      plan_hash: hash,
      pid: crash.pid,
      exit_code: crash.exit.code,
      exit_signal: crash.exit.signal,
    }),
  );

  const evidence = await restartAndSnapshot(options, log);
  return { plan, planHash: hash, killed: crash.killed, exit: crash.exit, stderr: crash.stderr, ...evidence };
}
