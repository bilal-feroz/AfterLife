// `node crew/scheduler.ts` runs forever: every SWEEP_EVERY_MS (default 30
// minutes) it runs a sweep-and-resurrect cycle, and once per night window
// (from NIGHT_AT, `HH:MM` UTC, default 02:00) it runs the full night.
//
// It is built on Omega's durable task scheduling: each tick plans an
// `interval` schedule for the sweep cycle and a `daily` one for the night with
// runDueOmegaDurableTaskSchedules, and queues each due run through a queue port
// that refuses a scheduleRunKey it has seen. The night's schedule always plans
// from the start of the latest window, so every tick inside one window gives
// the same key: a repeated or late trigger runs each night at most once. A
// worker pass then runs every queued task; a task whose process died stays
// queued and runs on the next tick (the night resumes from its checkpoint).
//
// The queue lives in `.afterlife/scheduler/state.json` (temp file, then
// rename). The loop takes an injectable clock and a stop signal.

import { join } from "node:path";
import { readFileSync } from "node:fs";
import {
  runDueOmegaDurableTaskSchedules,
  type OmegaDurableTaskDueRunQueuePort,
  type OmegaDurableTaskDueRunReceipt,
  type OmegaDurableTaskSchedule,
  type OmegaDurableTaskSchedulePlan,
} from "@future-agi/omega-core";
import { requirePositiveInteger, systemLoopClock, type LoopClock } from "../chaos/loop.ts";
import { errorMessage, logLine, type Logger } from "../services/kit/http.ts";
import { isMainModule, readInteger, readText, type Env } from "../services/kit/service.ts";
import { runNightFromEnv, runSweepCycleFromEnv } from "./run-night.ts";
import { CREW_STATE_DIR } from "./surgeon/git.ts";
import { isObject, writeFileAtomic } from "./surgeon/support.ts";

/** Names the scheduler in its log lines. */
export const SCHEDULER_NAME = "scheduler";

export const SWEEP_EVERY_ENV = "SWEEP_EVERY_MS";
export const DEFAULT_SWEEP_EVERY_MS = 30 * 60_000;
/** How often the scheduler looks for due work. */
export const TICK_ENV = "SCHEDULER_TICK_MS";
export const DEFAULT_TICK_MS = 60_000;
/** When the night window opens each day, `HH:MM` in UTC. */
export const NIGHT_AT_ENV = "NIGHT_AT";
export const DEFAULT_NIGHT_AT = "02:00";

export const SWEEP_SCHEDULE_ID = "sweep-cycle";
export const NIGHT_SCHEDULE_ID = "night";
export const DAY_MS = 24 * 60 * 60_000;
/** A task that fails this many times is given up on and marked failed. */
export const MAX_TASK_ATTEMPTS = 3;
/** Finished tasks older than this are dropped from the state; their keys can never come back. */
export const KEEP_TASKS_MS = 7 * DAY_MS;

export type TaskStatus = "queued" | "done" | "failed";

/** One due run the queue port took. */
export type ScheduledTask = {
  /** The scheduleRunKey: `<scheduleId>::<taskId>::<nextEpochId>`. */
  key: string;
  scheduleId: string;
  epochId: string;
  /** The night it runs for, `YYYY-MM-DD`. */
  night: string;
  queuedAt: string;
  status: TaskStatus;
  /** Failed attempts. */
  attempts: number;
  finishedAt?: string;
  lastError?: string;
};

export type SchedulerState = { tasks: ScheduledTask[] };

export type SchedulerStore = { read(): SchedulerState; write(state: SchedulerState): void };

export type SchedulerConfig = {
  sweepEveryMs: number;
  tickMs: number;
  /** Milliseconds after UTC midnight at which the night window opens. */
  nightAtMs: number;
};

/** What the scheduler runs. Each throws when the work failed, so it is tried again. */
export type SchedulerRunners = {
  night(night: string): Promise<void>;
  sweepCycle(night: string): Promise<void>;
};

export type SchedulerContext = {
  config: SchedulerConfig;
  store: SchedulerStore;
  runners: SchedulerRunners;
  clock: LoopClock;
  signal?: AbortSignal;
  log: Logger;
};

export type RanTask = { key: string; scheduleId: string; night: string; status: TaskStatus; error?: string };

export type TickReport = { at: string; receipt: OmegaDurableTaskDueRunReceipt; ran: RanTask[] };

// ---------------------------------------------------------------------------
// Settings

/** `HH:MM` (UTC) as milliseconds after midnight. Anything else throws. */
export function parseNightAt(text: string): number {
  const match = /^(\d{2}):(\d{2})$/.exec(text.trim());
  const hours = Number(match?.[1]);
  const minutes = Number(match?.[2]);
  if (match === null || hours > 23 || minutes > 59) {
    throw new RangeError(`${NIGHT_AT_ENV} must be HH:MM in UTC, such as 02:00, got ${text}`);
  }
  return (hours * 60 + minutes) * 60_000;
}

/** Settings from SWEEP_EVERY_MS, SCHEDULER_TICK_MS and NIGHT_AT. */
export function schedulerConfigFromEnv(env: Env): SchedulerConfig {
  return {
    sweepEveryMs: requirePositiveInteger(SWEEP_EVERY_ENV, readInteger(env, SWEEP_EVERY_ENV, DEFAULT_SWEEP_EVERY_MS)),
    tickMs: requirePositiveInteger(TICK_ENV, readInteger(env, TICK_ENV, DEFAULT_TICK_MS)),
    nightAtMs: parseNightAt(readText(env, NIGHT_AT_ENV, DEFAULT_NIGHT_AT)),
  };
}

/** Where the scheduler keeps its queue under `root`. */
export function schedulerStatePath(root: string): string {
  return join(root, CREW_STATE_DIR, "scheduler", "state.json");
}

// ---------------------------------------------------------------------------
// The schedules

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** The UTC date of an epoch-ms time: the night it belongs to. */
export function nightOfMs(ms: number): string {
  return iso(ms).slice(0, 10);
}

/** The start of the latest night window at or before `nowMs`. */
export function windowStart(nowMs: number, nightAtMs: number): number {
  const today = Math.floor(nowMs / DAY_MS) * DAY_MS + nightAtMs;
  return today <= nowMs ? today : today - DAY_MS;
}

/**
 * Orders ISO times by the instant each one names, earliest first. Not by their
 * text: `03:00+01:00` is earlier than `02:30Z`.
 */
export function byInstant(a: string, b: string): number {
  return Date.parse(a) - Date.parse(b);
}

/** When the latest task of `scheduleId` was queued, if any was: the queue times ordered by instant, the last one. */
export function lastQueuedAt(state: SchedulerState, scheduleId: string): string | undefined {
  const times = state.tasks.filter((task) => task.scheduleId === scheduleId).map((task) => task.queuedAt);
  return times.sort(byInstant).at(-1);
}

/**
 * The two schedules at `nowMs`. The night's last run is always the window
 * before the latest one, so it is due from the window's start until the next,
 * and every plan in that time names the same epoch: the key the queue port
 * refuses after the first. The sweep cycle runs every `sweepEveryMs` from the
 * last time it was queued.
 */
export function schedulesAt(state: SchedulerState, nowMs: number, config: SchedulerConfig): OmegaDurableTaskSchedule[] {
  const window = windowStart(nowMs, config.nightAtMs);
  const lastSweep = lastQueuedAt(state, SWEEP_SCHEDULE_ID);
  return [
    {
      scheduleId: NIGHT_SCHEDULE_ID,
      taskId: NIGHT_SCHEDULE_ID,
      cadence: "daily",
      intervalMs: DAY_MS,
      lastRunAt: iso(window - DAY_MS),
      metadata: { night: nightOfMs(window) },
    },
    {
      scheduleId: SWEEP_SCHEDULE_ID,
      taskId: SWEEP_SCHEDULE_ID,
      cadence: "interval",
      intervalMs: config.sweepEveryMs,
      ...(lastSweep === undefined ? {} : { lastRunAt: lastSweep }),
      metadata: { night: nightOfMs(nowMs) },
    },
  ];
}

/** The night a plan runs for: its metadata's, else the date it was planned on. */
export function nightOfPlan(plan: Pick<OmegaDurableTaskSchedulePlan, "metadata" | "generatedAt">): string {
  const night = plan.metadata?.night;
  return typeof night === "string" ? night : plan.generatedAt.slice(0, 10);
}

// ---------------------------------------------------------------------------
// The queue

/** The scheduler's state in a JSON file; none yet means no tasks. */
export function fileSchedulerStore(path: string): SchedulerStore {
  return {
    read: () => {
      let json: unknown;
      try {
        json = JSON.parse(readFileSync(path, "utf8"));
      } catch (error) {
        if (isObject(error) && error.code === "ENOENT") {
          return { tasks: [] };
        }
        throw error;
      }
      if (!isObject(json) || !Array.isArray(json.tasks)) {
        throw new TypeError(`${path} holds no scheduler state`);
      }
      return { tasks: json.tasks as ScheduledTask[] };
    },
    write: (state) => writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`),
  };
}

/** A queue port that takes each due plan once: a scheduleRunKey it has seen is refused. */
export function schedulerQueue(store: SchedulerStore, queuedAt: string): OmegaDurableTaskDueRunQueuePort {
  return {
    queueDueTask: async (plan, { scheduleRunKey }) => {
      const state = store.read();
      if (state.tasks.some((task) => task.key === scheduleRunKey)) {
        return false;
      }
      const task: ScheduledTask = {
        key: scheduleRunKey,
        scheduleId: plan.scheduleId,
        epochId: plan.nextEpochId,
        night: nightOfPlan(plan),
        queuedAt,
        status: "queued",
        attempts: 0,
      };
      store.write({ tasks: [...state.tasks, task] });
      return true;
    },
  };
}

/** The state without finished tasks queued more than KEEP_TASKS_MS before `nowMs`. */
export function pruneTasks(state: SchedulerState, nowMs: number): SchedulerState {
  const cutoff = nowMs - KEEP_TASKS_MS;
  return { tasks: state.tasks.filter((task) => task.status === "queued" || Date.parse(task.queuedAt) >= cutoff) };
}

function updateTask(store: SchedulerStore, key: string, update: Partial<ScheduledTask>): void {
  const state = store.read();
  store.write({ tasks: state.tasks.map((task) => (task.key === key ? { ...task, ...update } : task)) });
}

// ---------------------------------------------------------------------------
// The worker and the loop

async function runTask(ctx: SchedulerContext, task: ScheduledTask): Promise<RanTask> {
  const line = { service: SCHEDULER_NAME, key: task.key, schedule: task.scheduleId, night: task.night };
  ctx.log({ ...line, event: "task_started" });
  const run = task.scheduleId === NIGHT_SCHEDULE_ID ? ctx.runners.night : ctx.runners.sweepCycle;
  try {
    await run(task.night);
    updateTask(ctx.store, task.key, { status: "done", finishedAt: iso(ctx.clock.now()) });
    ctx.log({ ...line, event: "task_done" });
    return { key: task.key, scheduleId: task.scheduleId, night: task.night, status: "done" };
  } catch (error) {
    const attempts = task.attempts + 1;
    const status: TaskStatus = attempts >= MAX_TASK_ATTEMPTS ? "failed" : "queued";
    const message = errorMessage(error);
    updateTask(ctx.store, task.key, { status, attempts, lastError: message });
    ctx.log({ ...line, event: status === "failed" ? "task_failed" : "task_retry_later", attempts, error: message });
    return { key: task.key, scheduleId: task.scheduleId, night: task.night, status, error: message };
  }
}

/** One tick: queue what is due, then run every queued task, oldest first, until the stop signal aborts. */
export async function tick(ctx: SchedulerContext): Promise<TickReport> {
  const nowMs = ctx.clock.now();
  const at = iso(nowMs);
  const receipt = await runDueOmegaDurableTaskSchedules({
    schedules: schedulesAt(ctx.store.read(), nowMs, ctx.config),
    queue: schedulerQueue(ctx.store, at),
    now: at,
  });
  const ran: RanTask[] = [];
  for (const task of ctx.store.read().tasks.filter((candidate) => candidate.status === "queued")) {
    if (ctx.signal?.aborted === true) {
      break;
    }
    ran.push(await runTask(ctx, task));
  }
  ctx.store.write(pruneTasks(ctx.store.read(), nowMs));
  return { at, receipt, ran };
}

export type SchedulerOptions = {
  config: SchedulerConfig;
  store: SchedulerStore;
  runners: SchedulerRunners;
  /** Default: the real clock. */
  clock?: LoopClock;
  /** Stops the loop at its next wait, or before its next task. */
  signal?: AbortSignal;
  /** Default: one JSON line on stdout. */
  log?: Logger;
};

/** Tick every `tickMs` until `signal` aborts. A tick that throws is logged, and the loop goes on. */
export async function runScheduler(options: SchedulerOptions): Promise<void> {
  const ctx: SchedulerContext = {
    config: options.config,
    store: options.store,
    runners: options.runners,
    clock: options.clock ?? systemLoopClock,
    signal: options.signal,
    log: options.log ?? logLine,
  };
  ctx.log({ service: SCHEDULER_NAME, event: "scheduler_started", ...ctx.config });
  while (options.signal?.aborted !== true) {
    try {
      const report = await tick(ctx);
      ctx.log({ service: SCHEDULER_NAME, event: "tick", at: report.at, ...report.receipt.counts, ran: report.ran.length });
    } catch (error) {
      ctx.log({ service: SCHEDULER_NAME, event: "tick_failed", error: errorMessage(error) });
    }
    if (!(await ctx.clock.sleep(ctx.config.tickMs, options.signal))) {
      break;
    }
  }
  ctx.log({ service: SCHEDULER_NAME, event: "scheduler_stopped" });
}

/** The crew's own runners: the full night (run-night) and the sweep-and-resurrect cycle, from the environment. */
export function crewRunners(env: Env, root: string, log: Logger = logLine): SchedulerRunners {
  return {
    night: async (night) => {
      const result = await runNightFromEnv(night, env, root, log);
      if (result.status === "failed") {
        throw new Error(result.error ?? `the night of ${night} failed`);
      }
    },
    sweepCycle: (night) => runSweepCycleFromEnv(night, env, root, log),
  };
}

async function main(): Promise<void> {
  const root = process.cwd();
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  await runScheduler({
    config: schedulerConfigFromEnv(process.env),
    store: fileSchedulerStore(schedulerStatePath(root)),
    runners: crewRunners(process.env, root),
    signal: controller.signal,
  });
}

if (isMainModule(import.meta.url)) {
  await main();
}
