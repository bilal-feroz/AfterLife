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
  crewRunners,
  DAY_MS,
  DEFAULT_SWEEP_EVERY_MS,
  DEFAULT_TICK_MS,
  fileSchedulerStore,
  KEEP_TASKS_MS,
  lastQueuedAt,
  MAX_TASK_ATTEMPTS,
  NIGHT_SCHEDULE_ID,
  nightOfPlan,
  parseNightAt,
  pruneTasks,
  runScheduler,
  schedulerConfigFromEnv,
  schedulerQueue,
  schedulerStatePath,
  schedulesAt,
  SWEEP_SCHEDULE_ID,
  tick,
  windowStart,
  type ScheduledTask,
  type SchedulerConfig,
  type SchedulerRunners,
  type SchedulerState,
  type SchedulerStore,
} from "./scheduler.ts";

const MINUTE = 60_000;
const CONFIG: SchedulerConfig = { sweepEveryMs: 25 * MINUTE, tickMs: 10 * MINUTE, nightAtMs: parseNightAt("02:00") };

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
    });
    assert.equal(DEFAULT_SWEEP_EVERY_MS, 30 * MINUTE);
    assert.deepEqual(schedulerConfigFromEnv({ SWEEP_EVERY_MS: "1000", SCHEDULER_TICK_MS: "50", NIGHT_AT: "23:45" }), {
      sweepEveryMs: 1000,
      tickMs: 50,
      nightAtMs: (23 * 60 + 45) * MINUTE,
    });
    assert.throws(() => schedulerConfigFromEnv({ SWEEP_EVERY_MS: "0" }), RangeError);
    assert.throws(() => parseNightAt("2am"), RangeError);
    assert.throws(() => parseNightAt("24:00"), RangeError);
    assert.throws(() => parseNightAt("02:60"), RangeError);
    assert.equal(schedulerStatePath("crew"), join("crew", ".afterlife", "scheduler", "state.json"));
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
