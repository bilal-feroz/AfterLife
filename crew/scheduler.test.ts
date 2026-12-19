import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { virtualClock, type LoopClock } from "../chaos/loop.ts";
import type { LogEntry } from "../services/kit/http.ts";
import { nightPaths } from "./night.ts";
import {
  byInstant,
  catchUpWord,
  crewRunners,
  DAY_MS,
  DEFAULT_SWEEP_EVERY_MS,
  DEFAULT_TICK_MS,
  fileSchedulerStore,
  firstRunOf,
  isFirstRun,
  KEEP_TASKS_MS,
  lastQueuedAt,
  MAX_TASK_ATTEMPTS,
  NIGHT_SCHEDULE_ID,
  NIGHT_SKIPPED_EVENT,
  nightOfPlan,
  nightSkippedEntry,
  parseNightAt,
  pruneTasks,
  readNightCatchUp,
  runScheduler,
  schedulerConfigFromEnv,
  schedulerQueue,
  schedulerStatePath,
  schedulesAt,
  skipsWindowNight,
  SWEEP_SCHEDULE_ID,
  tick,
  windowStart,
  type ScheduledTask,
  type SchedulerConfig,
  type SchedulerContext,
  type SchedulerRunners,
  type SchedulerState,
  type SchedulerStore,
} from "./scheduler.ts";

const MINUTE = 60_000;
const CONFIG: SchedulerConfig = {
  sweepEveryMs: 25 * MINUTE,
  tickMs: 10 * MINUTE,
  nightAtMs: parseNightAt("02:00"),
  catchUp: true,
};
/** NIGHT_CATCH_UP=off: a fresh scheduler skips the night of the window it starts in. */
const OFF: SchedulerConfig = { ...CONFIG, catchUp: false };

function memoryStore(initial: SchedulerState = { tasks: [] }): SchedulerStore & { state(): SchedulerState } {
  let state = structuredClone(initial);
  return {
    read: () => structuredClone(state),
    write: (next) => {
      state = structuredClone(next);
    },
    state: () => state,
  };
}

/** Runners that record each run as `<kind> <night>`, and fail a night while `failNights` is above zero. */
function recordingRunners(calls: string[], failNights = 0): SchedulerRunners {
  let failures = failNights;
  return {
    night: async (night) => {
      calls.push(`night ${night}`);
      if (failures > 0) {
        failures -= 1;
        throw new Error("the night failed");
      }
    },
    sweepCycle: async (night) => {
      calls.push(`sweep ${night}`);
    },
  };
}

/** A clock the test moves by hand; its waits end at once. */
function handClock(startMs: number): LoopClock & { set(ms: number): void } {
  let nowMs = startMs;
  return {
    now: () => nowMs,
    sleep: async () => true,
    set: (ms) => {
      nowMs = ms;
    },
  };
}

/** The `night_skipped` lines among `logs`. */
function skippedLines(logs: readonly LogEntry[]): LogEntry[] {
  return logs.filter((entry) => entry.event === NIGHT_SKIPPED_EVENT);
}

/** 17:42 UTC on Dec 19 (23:12 IST): inside the window that opened at 02:00 UTC on Dec 19, whose night is 2026-12-19. */
const EVENING = Date.UTC(2026, 11, 19, 17, 42);

/** The virtual clock, with the stop signal aborted when the loop is about to wait for the `ticks`-th time. */
function stoppingClock(startMs: number, ticks: number, controller: AbortController): LoopClock {
  const clock = virtualClock(startMs);
  return {
    now: clock.now,
    sleep: (ms, signal) => {
      if (clock.waits.length + 1 >= ticks) {
        controller.abort();
      }
      return clock.sleep(ms, signal);
    },
  };
}

describe("the scheduler's settings", () => {
  it("reads SWEEP_EVERY_MS, SCHEDULER_TICK_MS and NIGHT_AT, with defaults", () => {
    assert.deepEqual(schedulerConfigFromEnv({}), {
      sweepEveryMs: DEFAULT_SWEEP_EVERY_MS,
      tickMs: DEFAULT_TICK_MS,
      nightAtMs: 2 * 60 * MINUTE,
      catchUp: true,
    });
    assert.equal(DEFAULT_SWEEP_EVERY_MS, 30 * MINUTE);
    assert.deepEqual(
      schedulerConfigFromEnv({ SWEEP_EVERY_MS: "1000", SCHEDULER_TICK_MS: "50", NIGHT_AT: "23:45", NIGHT_CATCH_UP: "off" }),
      {
        sweepEveryMs: 1000,
        tickMs: 50,
        nightAtMs: (23 * 60 + 45) * MINUTE,
        catchUp: false,
      },
    );
    assert.throws(() => schedulerConfigFromEnv({ SWEEP_EVERY_MS: "0" }), RangeError);
    assert.throws(() => parseNightAt("2am"), RangeError);
    assert.throws(() => parseNightAt("24:00"), RangeError);
    assert.throws(() => parseNightAt("02:60"), RangeError);
    assert.equal(schedulerStatePath("crew"), join("crew", ".afterlife", "scheduler", "state.json"));
  });

  it("reads NIGHT_CATCH_UP as on or off, on when unset or blank, and refuses anything else", () => {
    assert.equal(readNightCatchUp({}), true);
    assert.equal(readNightCatchUp({ NIGHT_CATCH_UP: "  " }), true);
    assert.equal(readNightCatchUp({ NIGHT_CATCH_UP: "on" }), true);
    assert.equal(readNightCatchUp({ NIGHT_CATCH_UP: " On " }), true);
    assert.equal(readNightCatchUp({ NIGHT_CATCH_UP: "off" }), false);
    assert.equal(readNightCatchUp({ NIGHT_CATCH_UP: "OFF" }), false);
    for (const bad of ["maybe", "0", "1", "false", "yes", "of"]) {
      const refused = (error: unknown): boolean =>
        error instanceof RangeError && error.message === `NIGHT_CATCH_UP must be on or off, got ${bad}`;
      assert.throws(() => readNightCatchUp({ NIGHT_CATCH_UP: bad }), refused, bad);
      assert.throws(() => schedulerConfigFromEnv({ NIGHT_CATCH_UP: bad }), refused, bad);
    }
    assert.equal(catchUpWord(true), "on");
    assert.equal(catchUpWord(false), "off");
  });
});

describe("the schedules", () => {
  it("opens the night window at NIGHT_AT, and plans the night from its start", () => {
    const at0130 = Date.UTC(2026, 11, 19, 1, 30);
    const at0200 = Date.UTC(2026, 11, 19, 2, 0);
    assert.equal(windowStart(at0130, CONFIG.nightAtMs), Date.UTC(2026, 11, 18, 2, 0));
    assert.equal(windowStart(at0200, CONFIG.nightAtMs), at0200);
    const [night, sweep] = schedulesAt({ tasks: [] }, at0200 + 5 * MINUTE, CONFIG);
    assert.equal(night.scheduleId, NIGHT_SCHEDULE_ID);
    assert.equal(night.cadence, "daily");
    assert.equal(night.lastRunAt, new Date(at0200 - DAY_MS).toISOString());
    assert.deepEqual(night.metadata, { night: "2026-12-19" });
    assert.equal(sweep.scheduleId, SWEEP_SCHEDULE_ID);
    assert.equal(sweep.cadence, "interval");
    assert.equal(sweep.intervalMs, CONFIG.sweepEveryMs);
    assert.equal(sweep.lastRunAt, undefined);
    assert.deepEqual(sweep.metadata, { night: "2026-12-20" }, "a sweep after 02:00 belongs to the next night");
    const [, early] = schedulesAt({ tasks: [] }, at0130, CONFIG);
    assert.deepEqual(early.metadata, { night: "2026-12-19" }, "a sweep before 02:00 belongs to tonight");
  });

  it("takes the sweep's last run from the latest time it was queued, by instant, not by text", () => {
    const task = (scheduleId: string, queuedAt: string): ScheduledTask => ({
      key: `${scheduleId}-${queuedAt}`,
      scheduleId,
      epochId: queuedAt,
      night: "2026-12-19",
      queuedAt,
      status: "done",
      attempts: 0,
    });
    const state: SchedulerState = {
      tasks: [
        task(SWEEP_SCHEDULE_ID, "2026-12-19T02:30:00.000Z"),
        task(SWEEP_SCHEDULE_ID, "2026-12-19T03:00:00.000Z"),
        task(NIGHT_SCHEDULE_ID, "2026-12-19T04:00:00.000Z"),
        task(SWEEP_SCHEDULE_ID, "2026-12-19T02:00:00.000Z"),
      ],
    };
    assert.equal(lastQueuedAt(state, SWEEP_SCHEDULE_ID), "2026-12-19T03:00:00.000Z");
    assert.equal(lastQueuedAt(state, NIGHT_SCHEDULE_ID), "2026-12-19T04:00:00.000Z");
    assert.equal(lastQueuedAt({ tasks: [] }, SWEEP_SCHEDULE_ID), undefined);
    // 03:00 at UTC+1 is 02:00 UTC: earlier than 02:30 UTC, though its text sorts later.
    assert.deepEqual(
      ["2026-12-19T03:00:00+01:00", "2026-12-19T02:30:00Z", "2026-12-19T01:00:00Z"].sort(byInstant),
      ["2026-12-19T01:00:00Z", "2026-12-19T03:00:00+01:00", "2026-12-19T02:30:00Z"],
    );
  });

  it("names a plan's night from its metadata, else from when it was planned", () => {
    assert.equal(nightOfPlan({ metadata: { night: "2026-12-18" }, generatedAt: "2026-12-19T01:00:00.000Z" }), "2026-12-18");
    assert.equal(nightOfPlan({ generatedAt: "2026-12-19T01:00:00.000Z" }), "2026-12-19");
  });

  it("queues a due run once, and refuses a scheduleRunKey it has seen", async () => {
    const store = memoryStore();
    const queue = schedulerQueue(store, "2026-12-19T02:01:00.000Z");
    const plan = {
      scheduleId: NIGHT_SCHEDULE_ID,
      nextEpochId: "night-20261219T020000Z",
      metadata: { night: "2026-12-19" },
      generatedAt: "2026-12-19T02:01:00.000Z",
    } as unknown as Parameters<typeof queue.queueDueTask>[0];
    const key = "night::night::night-20261219T020000Z";
    assert.equal(await queue.queueDueTask(plan, { scheduleRunKey: key }), true);
    assert.equal(await queue.queueDueTask(plan, { scheduleRunKey: key }), false);
    assert.deepEqual(store.state().tasks, [
      {
        key,
        scheduleId: NIGHT_SCHEDULE_ID,
        epochId: "night-20261219T020000Z",
        night: "2026-12-19",
        queuedAt: "2026-12-19T02:01:00.000Z",
        status: "queued",
        attempts: 0,
      },
    ]);
  });

  it("drops finished tasks after a week, and keeps every queued one", () => {
    const nowMs = Date.UTC(2026, 11, 30);
    const task = (key: string, status: ScheduledTask["status"], ageMs: number): ScheduledTask => ({
      key,
      scheduleId: SWEEP_SCHEDULE_ID,
      epochId: key,
      night: "2026-12-19",
      queuedAt: new Date(nowMs - ageMs).toISOString(),
      status,
      attempts: 0,
    });
    const pruned = pruneTasks(
      { tasks: [task("old-done", "done", KEEP_TASKS_MS + 1), task("old-queued", "queued", KEEP_TASKS_MS + 1), task("new", "done", 1)] },
      nowMs,
    );
    assert.deepEqual(
      pruned.tasks.map((kept) => kept.key),
      ["old-queued", "new"],
    );
  });
});

describe("runScheduler", () => {
  it("runs a sweep cycle every SWEEP_EVERY_MS and each night once, a late one included, then stops on the signal", async () => {
    const store = memoryStore();
    const calls: string[] = [];
    const logs: LogEntry[] = [];
    const controller = new AbortController();
    const start = Date.UTC(2026, 11, 19, 1, 31);
    // Ticks at 01:31, 01:41, ..., 02:51: nine of them.
    await runScheduler({
      config: CONFIG,
      store,
      runners: recordingRunners(calls),
      clock: stoppingClock(start, 9, controller),
      signal: controller.signal,
      log: (entry) => {
        logs.push(entry);
      },
    });
    // Sweeps after 02:00 on Dec 19 belong to the night of Dec 20, whose run comes next.
    assert.deepEqual(calls, [
      "night 2026-12-18",
      "sweep 2026-12-19",
      "night 2026-12-19",
      "sweep 2026-12-20",
      "sweep 2026-12-20",
    ]);
    assert.ok(store.state().tasks.every((task) => task.status === "done"));
    assert.equal(logs.filter((entry) => entry.event === "tick").length, 9);
    assert.equal(logs.at(-1)?.event, "scheduler_stopped");

    // A second scheduler on the same queue, triggered again inside tonight's window, runs nothing twice.
    const again = new AbortController();
    await runScheduler({
      config: CONFIG,
      store,
      runners: recordingRunners(calls),
      clock: stoppingClock(Date.UTC(2026, 11, 19, 2, 45), 1, again),
      signal: again.signal,
      log: () => {},
    });
    assert.equal(calls.length, 5);
  });

  it("does not start when the signal has already aborted", async () => {
    const calls: string[] = [];
    const controller = new AbortController();
    controller.abort();
    await runScheduler({
      config: CONFIG,
      store: memoryStore(),
      runners: recordingRunners(calls),
      clock: virtualClock(0),
      signal: controller.signal,
      log: () => {},
    });
    assert.deepEqual(calls, []);
  });

  it("keeps a failed night queued and tries it again, and gives up after the third failure", async () => {
    const at = Date.UTC(2026, 11, 19, 2, 1);
    const clock = virtualClock(at);
    const store = memoryStore();
    const calls: string[] = [];
    const ctx = { config: CONFIG, store, runners: recordingRunners(calls, 1), clock, log: () => {} };
    const first = await tick(ctx);
    assert.equal(first.receipt.counts.queued, 2);
    assert.deepEqual(
      first.ran.map((ran) => [ran.scheduleId, ran.status]),
      [
        [NIGHT_SCHEDULE_ID, "queued"],
        [SWEEP_SCHEDULE_ID, "done"],
      ],
    );
    const second = await tick(ctx);
    assert.equal(second.receipt.counts.alreadyQueued, 1);
    assert.deepEqual(
      second.ran.map((ran) => [ran.scheduleId, ran.status]),
      [[NIGHT_SCHEDULE_ID, "done"]],
    );
    assert.deepEqual(calls, ["night 2026-12-19", "sweep 2026-12-20", "night 2026-12-19"]);

    const failing = memoryStore();
    const failingCalls: string[] = [];
    const failingCtx = { ...ctx, store: failing, runners: recordingRunners(failingCalls, 10) };
    for (let round = 0; round < MAX_TASK_ATTEMPTS + 1; round += 1) {
      await tick(failingCtx);
    }
    assert.equal(failingCalls.filter((call) => call.startsWith("night")).length, MAX_TASK_ATTEMPTS);
    const night = failing.state().tasks.find((task) => task.scheduleId === NIGHT_SCHEDULE_ID);
    assert.equal(night?.status, "failed");
    assert.equal(night?.attempts, MAX_TASK_ATTEMPTS);
    assert.equal(night?.lastError, "the night failed");
  });

  it("logs a tick that fails, and goes on", async () => {
    const logs: LogEntry[] = [];
    const controller = new AbortController();
    const broken: SchedulerStore = {
      read: () => {
        throw new Error("the state is unreadable");
      },
      write: () => {},
    };
    await runScheduler({
      config: CONFIG,
      store: broken,
      runners: recordingRunners([]),
      clock: stoppingClock(0, 2, controller),
      signal: controller.signal,
      log: (entry) => {
        logs.push(entry);
      },
    });
    assert.deepEqual(
      logs.filter((entry) => entry.event === "tick_failed").map((entry) => entry.error),
      ["the state is unreadable", "the state is unreadable"],
    );
  });
});

describe("NIGHT_CATCH_UP", () => {
  type Run = { calls: string[]; logs: LogEntry[]; clock: ReturnType<typeof handClock>; ctx: SchedulerContext };

  /** A scheduler on `store` with `config`, its clock at `startMs`, recording its runs and its log lines. */
  function scheduler(store: SchedulerStore, config: SchedulerConfig, startMs: number): Run {
    const calls: string[] = [];
    const logs: LogEntry[] = [];
    const clock = handClock(startMs);
    const ctx = { config, store, runners: recordingRunners(calls), clock, log: (entry: LogEntry) => logs.push(entry) };
    return { calls, logs, clock, ctx };
  }

  /** Tick once at each of `times`. */
  async function tickAt(run: Run, times: readonly number[]): Promise<void> {
    for (const at of times) {
      run.clock.set(at);
      await tick(run.ctx);
    }
  }

  function nightTasks(store: ReturnType<typeof memoryStore>): ScheduledTask[] {
    return store.state().tasks.filter((task) => task.scheduleId === NIGHT_SCHEDULE_ID);
  }

  it("off: the first tick inside a window queues no night, records the first run, logs night_skipped once, and runs the sweep cycle as before", async () => {
    const store = memoryStore();
    const run = scheduler(store, OFF, EVENING);
    const first = await tick(run.ctx);
    assert.equal(first.receipt.counts.queued, 1, "the sweep cycle only");
    assert.deepEqual(run.calls, ["sweep 2026-12-20"]);
    assert.deepEqual(store.state().firstRun, { at: "2026-12-19T17:42:00.000Z", startedFresh: true });
    assert.deepEqual(skippedLines(run.logs), [
      {
        service: "scheduler",
        event: "night_skipped",
        night: "2026-12-19",
        night_catch_up: "off",
        next_night: "2026-12-20",
        next_night_at: "2026-12-20T02:00:00.000Z",
        first_run_at: "2026-12-19T17:42:00.000Z",
      },
    ]);

    // Every later tick of the start window: a sweep cycle each SWEEP_EVERY_MS, no night, no second line.
    await tickAt(run, [Date.UTC(2026, 11, 19, 18, 10), Date.UTC(2026, 11, 19, 23, 59), Date.UTC(2026, 11, 20, 1, 59)]);
    assert.deepEqual(run.calls, ["sweep 2026-12-20", "sweep 2026-12-20", "sweep 2026-12-20", "sweep 2026-12-20"]);
    assert.deepEqual(nightTasks(store), []);
    assert.equal(skippedLines(run.logs).length, 1);
    assert.deepEqual(store.state().firstRun, { at: "2026-12-19T17:42:00.000Z", startedFresh: true }, "never overwritten");
  });

  it("off: the first tick of the next window queues that window's night, once", async () => {
    const store = memoryStore();
    const run = scheduler(store, OFF, EVENING);
    await tick(run.ctx);
    run.clock.set(Date.UTC(2026, 11, 20, 2, 0));
    const next = await tick(run.ctx);
    assert.equal(next.receipt.counts.queued, 2, "the night, and the sweep cycle due since 18:07");
    run.clock.set(Date.UTC(2026, 11, 20, 2, 30));
    const later = await tick(run.ctx);
    assert.equal(later.receipt.counts.queued, 1, "the sweep cycle");
    assert.equal(later.receipt.counts.alreadyQueued, 1, "the night's key is refused the second time");
    assert.deepEqual(run.calls, ["sweep 2026-12-20", "night 2026-12-20", "sweep 2026-12-21", "sweep 2026-12-21"]);
    assert.deepEqual(
      nightTasks(store).map((task) => [task.night, task.status]),
      [["2026-12-20", "done"]],
    );
    assert.equal(skippedLines(run.logs).length, 1);
  });

  it("off: a restart inside the start window still queues no night, and does not log night_skipped again", async () => {
    const store = memoryStore();
    await tick(scheduler(store, OFF, EVENING).ctx);
    const restarted = scheduler(store, OFF, Date.UTC(2026, 11, 19, 21, 0));
    await tickAt(restarted, [Date.UTC(2026, 11, 19, 21, 0), Date.UTC(2026, 11, 20, 1, 0)]);
    assert.deepEqual(restarted.calls, ["sweep 2026-12-20", "sweep 2026-12-20"]);
    assert.deepEqual(skippedLines(restarted.logs), []);
    assert.deepEqual(nightTasks(store), []);
    assert.deepEqual(store.state().firstRun, { at: "2026-12-19T17:42:00.000Z", startedFresh: true });
  });

  it("off: a restart in a later window queues that window's night at once, as today", async () => {
    const store = memoryStore();
    await tick(scheduler(store, OFF, EVENING).ctx);
    const restarted = scheduler(store, OFF, Date.UTC(2026, 11, 20, 9, 0));
    await tick(restarted.ctx);
    assert.deepEqual(restarted.calls, ["night 2026-12-20", "sweep 2026-12-21"]);
    assert.deepEqual(skippedLines(restarted.logs), []);
    const twoLater = scheduler(store, OFF, Date.UTC(2026, 11, 21, 9, 0));
    await tick(twoLater.ctx);
    assert.deepEqual(twoLater.calls, ["night 2026-12-21", "sweep 2026-12-22"]);
  });

  it("a state written before the record existed catches up as before, whatever NIGHT_CATCH_UP says, and is never logged as skipped", async () => {
    // An existing crew's state: tasks, no record. Its last sweep was even queued inside this very window.
    const legacy: ScheduledTask = {
      key: "sweep-cycle::sweep-cycle::sweep-cycle-20261219T170000000Z",
      scheduleId: SWEEP_SCHEDULE_ID,
      epochId: "sweep-cycle-20261219T170000000Z",
      night: "2026-12-20",
      queuedAt: "2026-12-19T17:00:00.000Z",
      status: "done",
      attempts: 0,
    };
    const store = memoryStore({ tasks: [legacy] });
    const run = scheduler(store, OFF, EVENING);
    await tick(run.ctx);
    assert.deepEqual(run.calls, ["night 2026-12-19", "sweep 2026-12-20"]);
    assert.deepEqual(store.state().firstRun, { at: "2026-12-19T17:42:00.000Z", startedFresh: false });
    assert.deepEqual(skippedLines(run.logs), []);
    await tickAt(run, [Date.UTC(2026, 11, 19, 20, 0), Date.UTC(2026, 11, 20, 2, 5)]);
    assert.deepEqual(run.calls, ["night 2026-12-19", "sweep 2026-12-20", "sweep 2026-12-20", "night 2026-12-20", "sweep 2026-12-21"]);
  });

  it("on, or unset: a fresh scheduler runs the window's night at once, as before, and logs nothing skipped", async () => {
    const settings = { SWEEP_EVERY_MS: String(25 * MINUTE), SCHEDULER_TICK_MS: String(10 * MINUTE) };
    for (const config of [CONFIG, schedulerConfigFromEnv(settings), schedulerConfigFromEnv({ ...settings, NIGHT_CATCH_UP: "on" })]) {
      const store = memoryStore();
      const run = scheduler(store, config, EVENING);
      await tickAt(run, [EVENING, Date.UTC(2026, 11, 19, 18, 10), Date.UTC(2026, 11, 20, 2, 5)]);
      assert.deepEqual(run.calls, ["night 2026-12-19", "sweep 2026-12-20", "sweep 2026-12-20", "night 2026-12-20", "sweep 2026-12-21"]);
      assert.deepEqual(skippedLines(run.logs), []);
      assert.deepEqual(store.state().firstRun, { at: "2026-12-19T17:42:00.000Z", startedFresh: true }, "the record is kept with catch-up on too");
    }
  });

  it("skips only the start window's night of a fresh scheduler with catch-up off, a first run at NIGHT_AT included", () => {
    assert.deepEqual(firstRunOf({ tasks: [] }, EVENING), { at: "2026-12-19T17:42:00.000Z", startedFresh: true });
    const state: SchedulerState = { tasks: [], firstRun: firstRunOf({ tasks: [] }, EVENING) };
    assert.equal(skipsWindowNight(state, EVENING, OFF), true);
    assert.equal(skipsWindowNight(state, Date.UTC(2026, 11, 20, 1, 59, 59), OFF), true, "the start window lasts until the next NIGHT_AT");
    assert.equal(skipsWindowNight(state, Date.UTC(2026, 11, 20, 2, 0), OFF), false);
    assert.equal(skipsWindowNight(state, EVENING, CONFIG), false, "catch-up on");
    assert.equal(skipsWindowNight({ tasks: [] }, EVENING, OFF), false, "no record yet");
    assert.equal(skipsWindowNight({ tasks: [], firstRun: { at: state.firstRun?.at ?? "", startedFresh: false } }, EVENING, OFF), false, "an older state");
    const atNightAt: SchedulerState = { tasks: [], firstRun: firstRunOf({ tasks: [] }, Date.UTC(2026, 11, 19, 2, 0)) };
    assert.equal(skipsWindowNight(atNightAt, Date.UTC(2026, 11, 19, 2, 0), OFF), true, "a window that begins as it first runs had begun");

    const [skipped] = schedulesAt(state, EVENING, OFF);
    assert.equal(skipped.lastRunAt, "2026-12-19T02:00:00.000Z", "the window's own start: not due until the next window");
    const [usual] = schedulesAt(state, EVENING, CONFIG);
    assert.equal(usual.lastRunAt, "2026-12-18T02:00:00.000Z", "the window before: due now");

    // A first run a minute before NIGHT_AT skips the window that is about to close; the next night runs a minute later.
    assert.deepEqual(nightSkippedEntry(Date.UTC(2026, 11, 19, 1, 59), OFF), {
      service: "scheduler",
      event: "night_skipped",
      night: "2026-12-18",
      night_catch_up: "off",
      next_night: "2026-12-19",
      next_night_at: "2026-12-19T02:00:00.000Z",
      first_run_at: "2026-12-19T01:59:00.000Z",
    });
  });
});

describe("the scheduler on disk", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-scheduler-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("keeps its queue in a file, starting empty, and refuses a file that is not its state", () => {
    const path = schedulerStatePath(root);
    const store = fileSchedulerStore(path);
    assert.deepEqual(store.read(), { tasks: [] });
    store.write({ tasks: [] });
    assert.deepEqual(fileSchedulerStore(path).read(), { tasks: [] });
    writeFileSync(path, "[]");
    assert.throws(() => store.read(), TypeError);
  });

  it("keeps the record of the first run, and refuses one that is not a record", () => {
    const path = schedulerStatePath(root);
    const store = fileSchedulerStore(path);
    const firstRun = { at: "2026-12-19T17:42:00.000Z", startedFresh: true };
    store.write({ tasks: [], firstRun });
    assert.deepEqual(fileSchedulerStore(path).read(), { tasks: [], firstRun });
    for (const bad of [{ at: "soon", startedFresh: true }, { at: firstRun.at }, { at: firstRun.at, startedFresh: "yes" }, "2026-12-19"]) {
      writeFileSync(path, JSON.stringify({ tasks: [], firstRun: bad }));
      assert.throws(() => store.read(), /holds a firstRun that is not when the scheduler first ran/, JSON.stringify(bad));
      assert.equal(isFirstRun(bad), false);
    }
    assert.equal(isFirstRun(firstRun), true);
  });

  it("with catch-up off, survives every restart: no night in the start window, no second night_skipped, and each later night once", async () => {
    const path = schedulerStatePath(root);
    const calls: string[] = [];
    /** One scheduler process from `startMs`, ticking `ticks` times ten minutes apart, on the state file. */
    const runProcess = async (startMs: number, ticks: number): Promise<LogEntry[]> => {
      const logs: LogEntry[] = [];
      const controller = new AbortController();
      await runScheduler({
        config: OFF,
        store: fileSchedulerStore(path),
        runners: recordingRunners(calls),
        clock: stoppingClock(startMs, ticks, controller),
        signal: controller.signal,
        log: (entry) => logs.push(entry),
      });
      return logs;
    };
    const firstRun = { at: "2026-12-19T17:42:00.000Z", startedFresh: true };

    // Started at 23:12 IST: ticks at 17:42, 17:52 and 18:02 UTC.
    const started = await runProcess(EVENING, 3);
    assert.deepEqual(calls, ["sweep 2026-12-20"]);
    assert.equal(skippedLines(started).length, 1);
    assert.deepEqual(fileSchedulerStore(path).read().firstRun, firstRun, "queueing, running and pruning keep the record");

    // Killed, and started again inside the same window.
    const sameWindow = await runProcess(Date.UTC(2026, 11, 19, 21, 0), 1);
    assert.deepEqual(calls, ["sweep 2026-12-20", "sweep 2026-12-20"]);
    assert.deepEqual(skippedLines(sameWindow), []);

    // Started again in the next window, twice.
    const nextWindow = await runProcess(Date.UTC(2026, 11, 20, 2, 5), 1);
    await runProcess(Date.UTC(2026, 11, 20, 2, 20), 1);
    assert.deepEqual(calls, ["sweep 2026-12-20", "sweep 2026-12-20", "night 2026-12-20", "sweep 2026-12-21"]);
    assert.deepEqual(skippedLines(nextWindow), []);
    const state = fileSchedulerStore(path).read();
    assert.deepEqual(state.firstRun, firstRun, "never overwritten");
    assert.equal(state.tasks.filter((task) => task.scheduleId === NIGHT_SCHEDULE_ID).length, 1);
  });

  it("catches up on a state file written before the record existed, and adds the record to it", async () => {
    const path = schedulerStatePath(root);
    const legacy: ScheduledTask = {
      key: "night::night::night-20261218T020000000Z",
      scheduleId: NIGHT_SCHEDULE_ID,
      epochId: "night-20261218T020000000Z",
      night: "2026-12-18",
      queuedAt: "2026-12-18T02:01:00.000Z",
      status: "done",
      attempts: 0,
    };
    fileSchedulerStore(path).write({ tasks: [legacy] });
    assert.equal(Object.hasOwn(JSON.parse(readFileSync(path, "utf8")) as object, "firstRun"), false, "the old format");
    const calls: string[] = [];
    const logs: LogEntry[] = [];
    const controller = new AbortController();
    await runScheduler({
      config: OFF,
      store: fileSchedulerStore(path),
      runners: recordingRunners(calls),
      clock: stoppingClock(EVENING, 1, controller),
      signal: controller.signal,
      log: (entry) => logs.push(entry),
    });
    assert.deepEqual(calls, ["night 2026-12-19", "sweep 2026-12-20"]);
    assert.deepEqual(skippedLines(logs), []);
    assert.deepEqual(fileSchedulerStore(path).read().firstRun, { at: "2026-12-19T17:42:00.000Z", startedFresh: false });
  });

  it("runs the crew's night through run-night, which does not run a finished night again", async () => {
    const night = "2026-12-18";
    const paths = nightPaths(root, night);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.finished, JSON.stringify({ night, finishedAt: "2026-12-18T03:00:00.000Z" }));
    await crewRunners({}, root, () => {}).night(night);
    assert.deepEqual(
      logEvents(root).map((line) => [line.role, line.event, line.night]),
      [["night-shift", "night_already_finished", night]],
    );
    assert.equal(existsSync(paths.checkpoint), false, "no step ran, so nothing was checkpointed");
  });

  it("throws when the crew's night fails, so the scheduler keeps it queued and tries again", async () => {
    // A folder where the shop database should be cannot be opened, so the sweep fails at once.
    const night = "2026-12-17";
    await assert.rejects(crewRunners({ SHOP_DB: root }, root, () => {}).night(night), /sweep/);
    const events = logEvents(root).map((line) => line.event);
    assert.ok(events.includes("sweep_failed"), events.join(", "));
    assert.equal(events.at(-1), "night_failed");
    assert.equal(existsSync(nightPaths(root, night).finished), false);
  });
});

/** The lines of the night-shift log's JSON twin under `root`. */
function logEvents(root: string): { role: string; event: string; night: string }[] {
  return readFileSync(join(root, "runs", "night-shift.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { role: string; event: string; night: string });
}
