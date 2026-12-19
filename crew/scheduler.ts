// `node crew/scheduler.ts` runs forever: every SWEEP_EVERY_MS (default 30
// minutes) it runs a sweep-and-resurrect cycle, and once per night window
// (from NIGHT_AT, `HH:MM` UTC, default 02:00) it runs the full night.
//
// Each run names its night by crew/night-window.ts: the night run at NIGHT_AT
// on date N is the night N, and a sweep cycle belongs to the night whose run
// comes next after it, so the Morning Report of N counts every cycle of the
// shift that just ended.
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
// NIGHT_CATCH_UP decides whether a fresh scheduler runs the night whose window
// had already begun when it first ran: `on` (the default) runs it at once;
// `off` skips it, so a shift started in the evening gets its first night at the
// next NIGHT_AT, covering the whole shift. The first tick records when the
// scheduler first ran in its state, once, and never overwrites it, so a restart
// inside that window still skips the night and a restart in a later window runs
// that window's night as usual. Skipping logs one `night_skipped` line, on the
// first tick only. A state written before the record existed (it holds tasks
// but no record) always catches up, so an existing crew's nights do not change.
//
// The queue and the record live in `.afterlife/scheduler/state.json` (temp
// file, then rename). The loop takes an injectable clock and a stop signal.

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
import { errorMessage, logLine, type LogEntry, type Logger } from "../services/kit/http.ts";
import { isMainModule, readInteger, readText, type Env } from "../services/kit/service.ts";
import { DAY_MS, DEFAULT_NIGHT_AT, NIGHT_AT_ENV, parseNightAt, requireNightOfTime } from "./night-window.ts";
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
/** NIGHT_AT and its parsing live in crew/night-window.ts, with the rule that names a moment's night. */
export { DAY_MS, DEFAULT_NIGHT_AT, NIGHT_AT_ENV, parseNightAt };
/** Whether a fresh scheduler runs the night whose window had already begun when it first ran: `on` (default) or `off`. */
export const NIGHT_CATCH_UP_ENV = "NIGHT_CATCH_UP";
/** The line the scheduler logs, once, when it skips the night of the window it started in. */
export const NIGHT_SKIPPED_EVENT = "night_skipped";

export const SWEEP_SCHEDULE_ID = "sweep-cycle";
export const NIGHT_SCHEDULE_ID = "night";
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

/** When the scheduler first ran: recorded in its state on its first tick, once, and never overwritten. */
export type FirstRun = {
  /** When it first ran, ISO. For a state written before this record existed, when the record was added. */
  at: string;
  /**
   * Whether its state held no task then, so `at` is its very first run. False
   * for a state written before this record existed: that scheduler had run
   * before, so it has no start window to skip, and it always catches up.
   */
  startedFresh: boolean;
};

/** The queue, and when the scheduler first ran (absent until its first tick). */
export type SchedulerState = { tasks: ScheduledTask[]; firstRun?: FirstRun };

export type SchedulerStore = { read(): SchedulerState; write(state: SchedulerState): void };

export type SchedulerConfig = {
  sweepEveryMs: number;
  tickMs: number;
  /** Milliseconds after UTC midnight at which the night window opens. */
  nightAtMs: number;
  /** NIGHT_CATCH_UP: whether a fresh scheduler runs the night whose window had begun when it first ran. */
  catchUp: boolean;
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

/**
 * NIGHT_CATCH_UP: `on` (true), the default when unset or blank, or `off`
 * (false), in any case and with blanks around. Anything else is a RangeError
 * naming the setting.
 */
export function readNightCatchUp(env: Env): boolean {
  const raw = env[NIGHT_CATCH_UP_ENV]?.trim().toLowerCase();
  if (raw === undefined || raw === "" || raw === "on") {
    return true;
  }
  if (raw === "off") {
    return false;
  }
  throw new RangeError(`${NIGHT_CATCH_UP_ENV} must be on or off, got ${env[NIGHT_CATCH_UP_ENV]}`);
}

/** NIGHT_CATCH_UP as it is written: `on` or `off`. */
export function catchUpWord(catchUp: boolean): "on" | "off" {
  return catchUp ? "on" : "off";
}

/** Settings from SWEEP_EVERY_MS, SCHEDULER_TICK_MS, NIGHT_AT and NIGHT_CATCH_UP. */
export function schedulerConfigFromEnv(env: Env): SchedulerConfig {
  return {
    sweepEveryMs: requirePositiveInteger(SWEEP_EVERY_ENV, readInteger(env, SWEEP_EVERY_ENV, DEFAULT_SWEEP_EVERY_MS)),
    tickMs: requirePositiveInteger(TICK_ENV, readInteger(env, TICK_ENV, DEFAULT_TICK_MS)),
    nightAtMs: parseNightAt(readText(env, NIGHT_AT_ENV, DEFAULT_NIGHT_AT)),
    catchUp: readNightCatchUp(env),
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

/** The record a scheduler makes on its first tick at `nowMs`: it started fresh when its state held no task yet. */
export function firstRunOf(state: SchedulerState, nowMs: number): FirstRun {
  return { at: iso(nowMs), startedFresh: state.tasks.length === 0 };
}

/**
 * Whether the night of the window open at `nowMs` is skipped: NIGHT_CATCH_UP
 * is off, the scheduler started fresh, and that window is the one that had
 * begun when it first ran. Any later window's night runs as usual.
 */
export function skipsWindowNight(state: SchedulerState, nowMs: number, config: SchedulerConfig): boolean {
  const first = state.firstRun;
  if (config.catchUp || first === undefined || !first.startedFresh) {
    return false;
  }
  return windowStart(Date.parse(first.at), config.nightAtMs) === windowStart(nowMs, config.nightAtMs);
}

/**
 * The `night_skipped` line for a scheduler that first ran at `nowMs`: the
 * night it skips, NIGHT_CATCH_UP, and the next night, with when it runs (ISO).
 */
export function nightSkippedEntry(nowMs: number, config: SchedulerConfig): LogEntry {
  const window = windowStart(nowMs, config.nightAtMs);
  const next = window + DAY_MS;
  return {
    service: SCHEDULER_NAME,
    event: NIGHT_SKIPPED_EVENT,
    night: nightOfMs(window),
    night_catch_up: catchUpWord(config.catchUp),
    next_night: nightOfMs(next),
    next_night_at: iso(next),
    first_run_at: iso(nowMs),
  };
}

/**
 * The two schedules at `nowMs`. The night's last run is always the window
 * before the latest one, so it is due from the window's start until the next,
 * and every plan in that time names the same epoch: the key the queue port
 * refuses after the first. While skipsWindowNight says the window's night is
 * skipped, its last run is the window itself, so it is not due until the next
 * window. The sweep cycle runs every `sweepEveryMs` from the last time it was
 * queued, for the night whose run comes next (nightOfTime).
 */
export function schedulesAt(state: SchedulerState, nowMs: number, config: SchedulerConfig): OmegaDurableTaskSchedule[] {
  const window = windowStart(nowMs, config.nightAtMs);
  const lastSweep = lastQueuedAt(state, SWEEP_SCHEDULE_ID);
  const lastNight = skipsWindowNight(state, nowMs, config) ? window : window - DAY_MS;
  return [
    {
      scheduleId: NIGHT_SCHEDULE_ID,
      taskId: NIGHT_SCHEDULE_ID,
      cadence: "daily",
      intervalMs: DAY_MS,
      lastRunAt: iso(lastNight),
      metadata: { night: nightOfMs(window) },
    },
    {
      scheduleId: SWEEP_SCHEDULE_ID,
      taskId: SWEEP_SCHEDULE_ID,
      cadence: "interval",
      intervalMs: config.sweepEveryMs,
      ...(lastSweep === undefined ? {} : { lastRunAt: lastSweep }),
      metadata: { night: requireNightOfTime(nowMs, config.nightAtMs) },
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

/** Whether `value` is a FirstRun record: an ISO time `at` and a boolean `startedFresh`. */
export function isFirstRun(value: unknown): value is FirstRun {
  if (!isObject(value)) {
    return false;
  }
  const { at, startedFresh } = value;
  return typeof at === "string" && Number.isFinite(Date.parse(at)) && typeof startedFresh === "boolean";
}

/** The scheduler's state in a JSON file; none yet means no tasks and no record of a first run. */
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
      const tasks = json.tasks as ScheduledTask[];
      const firstRun: unknown = json.firstRun;
      if (firstRun === undefined) {
        return { tasks };
      }
      if (!isFirstRun(firstRun)) {
        throw new TypeError(`${path} holds a firstRun that is not when the scheduler first ran`);
      }
      return { tasks, firstRun: { at: firstRun.at, startedFresh: firstRun.startedFresh } };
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
      store.write({ ...state, tasks: [...state.tasks, task] });
      return true;
    },
  };
}

/** The state without finished tasks queued more than KEEP_TASKS_MS before `nowMs`; the record of the first run is kept. */
export function pruneTasks(state: SchedulerState, nowMs: number): SchedulerState {
  const cutoff = nowMs - KEEP_TASKS_MS;
  return { ...state, tasks: state.tasks.filter((task) => task.status === "queued" || Date.parse(task.queuedAt) >= cutoff) };
}

function updateTask(store: SchedulerStore, key: string, update: Partial<ScheduledTask>): void {
  const state = store.read();
  store.write({ ...state, tasks: state.tasks.map((task) => (task.key === key ? { ...task, ...update } : task)) });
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

/**
 * The state, with when the scheduler first ran recorded on its first tick:
 * once, and never overwritten, so a restart finds it there. A fresh scheduler
 * that skips the night of the window it started in logs `night_skipped` then,
 * and only then.
 */
function recordFirstRun(ctx: SchedulerContext, nowMs: number): SchedulerState {
  const state = ctx.store.read();
  if (state.firstRun !== undefined) {
    return state;
  }
  const recorded: SchedulerState = { ...state, firstRun: firstRunOf(state, nowMs) };
  ctx.store.write(recorded);
  if (skipsWindowNight(recorded, nowMs, ctx.config)) {
    ctx.log(nightSkippedEntry(nowMs, ctx.config));
  }
  return recorded;
}

/**
 * One tick: record the first run if this is it, queue what is due, then run
 * every queued task, oldest first, until the stop signal aborts.
 */
export async function tick(ctx: SchedulerContext): Promise<TickReport> {
  const nowMs = ctx.clock.now();
  const at = iso(nowMs);
  const receipt = await runDueOmegaDurableTaskSchedules({
    schedules: schedulesAt(recordFirstRun(ctx, nowMs), nowMs, ctx.config),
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
