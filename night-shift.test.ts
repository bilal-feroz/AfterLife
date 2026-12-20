import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:net";
import { CRASH_POINT_ENV } from "./chaos/crashpoints.ts";
import { virtualClock, type LoopClock } from "./chaos/loop.ts";
import { factDirs, gatherFacts, type NightFacts } from "./crew/clerk/facts.ts";
import { coroner } from "./crew/clerk/renderers/coroner.ts";
import { nightLogPaths } from "./crew/log.ts";
import { NIGHT_CRASH_ENV, NIGHT_HOLD_ENV } from "./crew/night.ts";
import { DEFAULT_NIGHT_AT_MS, parseNightAt } from "./crew/night-window.ts";
import { appendCycleRecord } from "./crew/resurrector/summary.ts";
import {
  fileSchedulerStore,
  nightSkippedEntry,
  runScheduler,
  type SchedulerConfig,
  type SchedulerRunners,
} from "./crew/scheduler.ts";
import { listen, type LogEntry } from "./services/kit/http.ts";
import { waitFor } from "./services/kit/testing.ts";
import { startShopFixture } from "./shop/testing.ts";
import {
  BAD_PORT_CODE,
  badPortProblem,
  chaosLineHandler,
  chaosRouter,
  checkServicePorts,
  childEnv,
  childLogPath,
  crewLineHandler,
  crewRouter,
  DEFAULT_RESTART_CAP_MS,
  DEFAULT_RESTART_MS,
  DEFAULT_STOP_GRACE_MS,
  deathCause,
  deathMessage,
  durationText,
  exitText,
  failuresAfter,
  firstPortProblem,
  isStderrNoise,
  HEALTHY_AFTER_MS,
  killProcessTree,
  NIGHT_RESTOCK_BELOW,
  nightShiftChildren,
  nightShiftConfigFromEnv,
  nightShiftLog,
  parseJsonLine,
  politeStopSignal,
  portProblemMessage,
  requireFixedBasePort,
  restartDelayMs,
  restartPolicyFromEnv,
  ROOT,
  runNightShift,
  servicePorts,
  servicesAnswer,
  serviceUrlsAt,
  signedExitCode,
  skippedNightLine,
  startChild,
  startedLine,
  startMessage,
  stillWaitingMessage,
  tryBind,
  WINDOWS_EXCLUDED_PORTS_COMMAND,
  withNightRestock,
  type ChildSpec,
  type RestartPolicy,
  type ShiftLog,
} from "./night-shift.ts";

const HASH = "0123456789abcdef".repeat(4);
const EACCES = "Error: listen EACCES: permission denied 127.0.0.1:4500";
const HOUR = 60 * 60_000;
const OTHER_HASH = "fedcba9876543210".repeat(4);

type LogRecord = { at: string; night: string; role: string; event: string; message: string; [key: string]: unknown };

/** The night's log lines in `runsDir`, oldest first; none when there is no log yet. */
function nightRecords(runsDir: string): LogRecord[] {
  const path = nightLogPaths(runsDir).json;
  if (!existsSync(path)) {
    return [];
  }
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogRecord);
}

function readIfThere(path: string): string {
  return existsSync(path) ? readFileSync(path, "utf8") : "";
}

/**
 * Whether the child's log at `path` holds every one of `lines`. A test waits
 * for all the lines it asserts on before it stops the child: its stdout and
 * stderr are two pipes, read apart, so the second of two lines can still be on
 * its way when the first is in the log.
 */
function logHolds(path: string, lines: readonly string[]): boolean {
  const log = readIfThere(path);
  return lines.every((line) => log.includes(line));
}

/** Our environment, minus the test runner's context, for the stub children. */
function stubEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  return env;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

describe("restarts", () => {
  const policy: RestartPolicy = { baseMs: 1000, capMs: 60_000, healthyAfterMs: 60_000 };

  it("waits the base time, doubles it for every quick death in a row, and stops at the cap", () => {
    let failures = 0;
    const waits: number[] = [];
    for (let death = 0; death < 8; death += 1) {
      failures = failuresAfter(failures, 10, policy);
      waits.push(restartDelayMs(failures, policy));
    }
    assert.deepEqual(waits, [1000, 2000, 4000, 8000, 16_000, 32_000, 60_000, 60_000]);
    assert.equal(restartDelayMs(10_000, policy), 60_000, "no overflow, however many deaths");
  });

  it("starts the count again after a child ran healthily", () => {
    assert.equal(failuresAfter(5, 60_000, policy), 1);
    assert.equal(restartDelayMs(failuresAfter(5, 60_000, policy), policy), 1000);
    assert.equal(failuresAfter(5, 59_999, policy), 6);
  });

  it("reads the backoff from the environment and refuses zero", () => {
    assert.deepEqual(restartPolicyFromEnv({}), {
      baseMs: DEFAULT_RESTART_MS,
      capMs: DEFAULT_RESTART_CAP_MS,
      healthyAfterMs: HEALTHY_AFTER_MS,
    });
    assert.deepEqual(restartPolicyFromEnv({ NIGHT_SHIFT_RESTART_MS: "250", NIGHT_SHIFT_RESTART_CAP_MS: "4000" }), {
      baseMs: 250,
      capMs: 4000,
      healthyAfterMs: HEALTHY_AFTER_MS,
    });
    assert.throws(() => restartPolicyFromEnv({ NIGHT_SHIFT_RESTART_MS: "0" }), RangeError);
    assert.throws(() => restartPolicyFromEnv({ NIGHT_SHIFT_RESTART_CAP_MS: "soon" }), RangeError);
  });
});

describe("night-shift's settings", () => {
  const root = join(tmpdir(), "afterlife-night-shift-settings");

  it("defaults to the services on 4100 to 4103, one shop database under .afterlife, and a keyless crew", () => {
    const config = nightShiftConfigFromEnv({}, root);
    assert.equal(config.mode, "keyless");
    assert.equal(config.shopDb, join(root, ".afterlife", "shop.db"));
    assert.equal(config.servicesDataDir, join(root, ".afterlife", "services"));
    assert.equal(config.basePort, 4100);
    assert.deepEqual(config.urls, {
      payments: "http://127.0.0.1:4100",
      inventory: "http://127.0.0.1:4101",
      shipping: "http://127.0.0.1:4102",
      mail: "http://127.0.0.1:4103",
    });
    assert.equal(config.runsDir, join(root, "runs"));
    assert.equal(config.timeZone, "UTC");
    assert.equal(config.nightAtMs, DEFAULT_NIGHT_AT_MS);
    assert.equal(config.graceMs, DEFAULT_STOP_GRACE_MS);
    assert.equal(nightShiftConfigFromEnv({ NIGHT_AT: "23:30" }, root).nightAtMs, (23 * 60 + 30) * 60_000);
    assert.throws(() => nightShiftConfigFromEnv({ NIGHT_AT: "late" }, root), /NIGHT_AT must be HH:MM/);
  });

  it("takes paths from the root, and the mode, the ports, the zone and the grace time from the environment", () => {
    const config = nightShiftConfigFromEnv(
      {
        SHOP_DB: join("data", "shop.db"),
        SERVICES_BASE_PORT: "5200",
        SERVICES_DATA_DIR: "svc",
        AFTERLIFE_LIVE: "1",
        AFTERLIFE_TZ: "Asia/Kolkata",
        NIGHT_SHIFT_STOP_GRACE_MS: "500",
      },
      root,
    );
    assert.equal(config.mode, "live");
    assert.equal(config.shopDb, join(root, "data", "shop.db"));
    assert.equal(config.servicesDataDir, join(root, "svc"));
    assert.equal(config.urls.mail, "http://127.0.0.1:5203");
    assert.equal(config.timeZone, "Asia/Kolkata");
    assert.equal(config.graceMs, 500);
    assert.deepEqual(serviceUrlsAt(7000), {
      payments: "http://127.0.0.1:7000",
      inventory: "http://127.0.0.1:7001",
      shipping: "http://127.0.0.1:7002",
      mail: "http://127.0.0.1:7003",
    });
  });

  it("refuses a free port for the services, a port with no room after it, a bad mode and a bad zone", () => {
    assert.throws(() => nightShiftConfigFromEnv({ SERVICES_BASE_PORT: "0" }, root), /fixed port/);
    assert.throws(() => requireFixedBasePort(65_533), RangeError);
    assert.equal(requireFixedBasePort(65_532), 65_532);
    assert.throws(() => nightShiftConfigFromEnv({ AFTERLIFE_LIVE: "maybe" }, root), RangeError);
    assert.throws(() => nightShiftConfigFromEnv({ AFTERLIFE_TZ: "Mars/Olympus_Mons" }, root), /AFTERLIFE_TZ/);
  });

  it("starts the services, the traffic, the outage generator and the crew, sharing one database and the services' URLs", () => {
    const config = nightShiftConfigFromEnv({}, ROOT);
    const onChaosLine = (): void => undefined;
    const env = {
      ORDERS_PER_MINUTE: "9",
      [CRASH_POINT_ENV]: "after-charge",
      [NIGHT_CRASH_ENV]: "after-sweep",
      [NIGHT_HOLD_ENV]: "report",
      NODE_TEST_CONTEXT: "child-v8",
      PAYMENTS_URL: "http://127.0.0.1:1",
    };
    const children = nightShiftChildren(config, env, onChaosLine);
    assert.deepEqual(
      children.map((child) => child.name),
      ["services", "traffic", "outage", "crew"],
    );
    for (const child of children) {
      assert.ok(existsSync(child.args[0]), `${child.args[0]} exists`);
      assert.equal(child.cwd, ROOT);
      assert.equal(child.env.SHOP_DB, config.shopDb);
      assert.equal(child.env.PAYMENTS_URL, "http://127.0.0.1:4100", "night-shift's own services win");
      assert.equal(child.env.MAIL_URL, "http://127.0.0.1:4103");
      assert.equal(child.env.SERVICES_BASE_PORT, "4100");
      assert.equal(child.env.SERVICES_DATA_DIR, config.servicesDataDir);
      assert.equal(child.env.ORDERS_PER_MINUTE, "9");
      for (const dropped of [CRASH_POINT_ENV, NIGHT_CRASH_ENV, NIGHT_HOLD_ENV, "NODE_TEST_CONTEXT"]) {
        assert.equal(Object.hasOwn(child.env, dropped), false, `${child.name} gets no ${dropped}`);
      }
    }
    assert.equal(typeof children[0].ready, "function", "the others wait for the services");
    assert.equal(children[2].onLine, onChaosLine, "the outage generator's lines are routed");
    assert.equal(children[3].onLine, undefined);
    const onCrewLine = (): void => undefined;
    assert.equal(nightShiftChildren(config, env, onChaosLine, onCrewLine)[3]?.onLine, onCrewLine, "the crew's lines are routed when asked");
    assert.equal(
      startMessage("keyless", children),
      "the night shift starts, keyless: the services, the traffic, the outage generator and the crew; each one's output goes to runs/<name>.log",
    );
    const line = startedLine(config, children);
    assert.equal(line.event, "night_shift_started");
    assert.equal(line.night_log, join(config.runsDir, "night-shift.log"));
    assert.equal(line.night_events, join(config.runsDir, "night-shift.jsonl"));
    assert.deepEqual(line.child_logs, {
      services: join(config.runsDir, "services.log"),
      traffic: join(config.runsDir, "traffic.log"),
      outage: join(config.runsDir, "outage.log"),
      crew: join(config.runsDir, "crew.log"),
    });
    assert.deepEqual(line.restock, { below: 100, units: 1000 });
  });

  it("turns the warehouse's deliveries on at 100 for every child when its own environment does not set them, and keeps an explicit value", () => {
    const config = nightShiftConfigFromEnv({}, ROOT);
    assert.equal(NIGHT_RESTOCK_BELOW, 100);
    assert.equal(childEnv({}, config).INVENTORY_RESTOCK_BELOW, "100");
    assert.equal(childEnv({ INVENTORY_RESTOCK_BELOW: "250" }, config).INVENTORY_RESTOCK_BELOW, "250");
    assert.equal(childEnv({ INVENTORY_RESTOCK_BELOW: "" }, config).INVENTORY_RESTOCK_BELOW, "", "a blank value, which turns deliveries off, is kept");
    assert.equal(childEnv({ INVENTORY_DELIVERY_UNITS: "40" }, config).INVENTORY_DELIVERY_UNITS, "40");
    for (const child of nightShiftChildren(config, {}, () => undefined)) {
      assert.equal(child.env.INVENTORY_RESTOCK_BELOW, "100", child.name);
    }
    const own = { INVENTORY_RESTOCK_BELOW: "7" };
    assert.equal(withNightRestock(own), own, "an environment that sets it is passed through as it is");
    assert.deepEqual(withNightRestock({ A: "1" }), { A: "1", INVENTORY_RESTOCK_BELOW: "100" });
  });

  it("checks the deliveries the services will get before it starts anything", () => {
    assert.deepEqual(nightShiftConfigFromEnv({}, ROOT).restock, { below: 100, units: 1000 });
    assert.deepEqual(
      nightShiftConfigFromEnv({ INVENTORY_RESTOCK_BELOW: "250", INVENTORY_DELIVERY_UNITS: "40" }, ROOT).restock,
      { below: 250, units: 40 },
    );
    assert.equal(nightShiftConfigFromEnv({ INVENTORY_RESTOCK_BELOW: " " }, ROOT).restock, undefined);
    assert.throws(() => nightShiftConfigFromEnv({ INVENTORY_RESTOCK_BELOW: "0" }, ROOT), /INVENTORY_RESTOCK_BELOW must be a positive integer, got 0/);
    assert.throws(() => nightShiftConfigFromEnv({ INVENTORY_DELIVERY_UNITS: "-3" }, ROOT), /INVENTORY_DELIVERY_UNITS must be a positive integer, got -3/);
    const off = nightShiftConfigFromEnv({ INVENTORY_RESTOCK_BELOW: " " }, ROOT);
    assert.equal(startedLine(off, []).restock, null);
  });

  it("checks NIGHT_CATCH_UP before it starts anything, and passes it to the crew as it is, with no default of its own", () => {
    const config = nightShiftConfigFromEnv({}, ROOT);
    assert.equal(config.catchUp, true);
    assert.equal(nightShiftConfigFromEnv({ NIGHT_CATCH_UP: "off" }, ROOT).catchUp, false);
    assert.throws(() => nightShiftConfigFromEnv({ NIGHT_CATCH_UP: "later" }, ROOT), /NIGHT_CATCH_UP must be on or off, got later/);
    assert.equal(Object.hasOwn(childEnv({}, config), "NIGHT_CATCH_UP"), false, "no default of its own");
    assert.equal(childEnv({ NIGHT_CATCH_UP: " Off " }, config).NIGHT_CATCH_UP, " Off ", "passed on as it is");
    const off = nightShiftConfigFromEnv({ NIGHT_CATCH_UP: "off" }, ROOT);
    for (const child of nightShiftChildren(off, { NIGHT_CATCH_UP: "off" }, () => undefined)) {
      assert.equal(child.env.NIGHT_CATCH_UP, "off", child.name);
    }
    assert.equal(startedLine(off, []).night_catch_up, "off");
    assert.equal(startedLine(config, []).night_catch_up, "on");
  });
});

describe("night-shift's words", () => {
  it("says how a child ended and how long things took", () => {
    assert.equal(exitText({ code: 1, signal: null }), "exit code 1");
    assert.equal(exitText({ code: null, signal: "SIGKILL" }), "signal SIGKILL");
    assert.equal(exitText({ code: null, signal: null }), "no exit status");
    assert.equal(durationText(250), "250 ms");
    assert.equal(durationText(1500), "1.5 s");
    assert.equal(durationText(90_000), "1.5 min");
    assert.equal(durationText(600_000), "10 min");
    assert.equal(durationText(45 * 60_000), "45 min");
  });

  it("reads a JSON object from a line, and nothing from anything else", () => {
    assert.deepEqual(parseJsonLine('{"event":"tick","ran":2}'), { event: "tick", ran: 2 });
    assert.equal(parseJsonLine("[1, 2]"), undefined);
    assert.equal(parseJsonLine("Warning: something"), undefined);
  });

  it("writes each line of the night's log to the night its time belongs to, by NIGHT_AT", () => {
    const dir = mkdtempSync(join(tmpdir(), "afterlife-night-shift-log-"));
    try {
      let at = "2026-12-19T01:59:00.000Z";
      nightShiftLog(dir, "UTC", DEFAULT_NIGHT_AT_MS, () => at)("night-shift", "child_started", "before 02:00 UTC");
      at = "2026-12-19T03:04:05.000Z";
      const shift = nightShiftLog(dir, "UTC", DEFAULT_NIGHT_AT_MS, () => at);
      shift("night-shift", "child_died", "the crew died (exit code 1) after 2 s", { child: "crew", exit_code: 1 });
      const [early, record] = nightRecords(dir);
      assert.equal(early.night, "2026-12-19", "before 02:00 UTC: the night that runs at 02:00 today");
      assert.deepEqual(record, {
        at: "2026-12-19T03:04:05.000Z",
        night: "2026-12-20",
        role: "night-shift",
        event: "child_died",
        message: "the crew died (exit code 1) after 2 s",
        child: "crew",
        exit_code: 1,
      });
      assert.equal(
        readFileSync(nightLogPaths(dir).text, "utf8"),
        "01:59:00  night-shift  before 02:00 UTC\n03:04:05  night-shift  the crew died (exit code 1) after 2 s\n",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the outage generator's lines in the night's log", () => {
  it("routes the six outage events with a readable message, the order id, the plan hash and the crash point", () => {
    const route = chaosRouter();
    assert.equal(route({ service: "outage-generator", event: "outage_scheduled", outage: 0, plan_hash: HASH }), undefined);
    assert.equal(route({ service: "legacy-worker", event: "order_finished", order_id: "ord-1" }), undefined);

    assert.deepEqual(
      route({
        event: "outage_started",
        outage: 0,
        plan_hash: HASH,
        plan: { jobId: "legacy", point: "after-charge", seed: 5 },
        disruption: { kind: "search-lag", durationMs: 600_000, searchLagMs: 1_200_000 },
        order_id: "ord-1",
      }),
      {
        event: "outage_started",
        message:
          "outage: a legacy worker takes order ord-1, to be SIGKILLed at after-charge (plan 0123456789ab); then payment search falls 20 min behind for 10 min",
        details: { source: "outage-generator", outage: 0, order_id: "ord-1", plan_hash: HASH, point: "after-charge" },
      },
    );
    assert.deepEqual(
      route({
        event: "worker_killed",
        outage: 0,
        plan_hash: HASH,
        order_id: "ord-1",
        point: "after-charge",
        pid: 4242,
        exit_code: null,
        exit_signal: "SIGKILL",
      }),
      {
        event: "worker_killed",
        message: "SIGKILLed legacy worker 4242 at after-charge, mid-job on order ord-1 (plan 0123456789ab)",
        details: { source: "outage-generator", outage: 0, order_id: "ord-1", plan_hash: HASH, pid: 4242, point: "after-charge" },
      },
    );
    assert.deepEqual(
      route({ event: "order_stuck", outage: 0, plan_hash: HASH, order_id: "ord-1", status: "PROCESSING", killed: true }),
      {
        event: "order_stuck",
        message: "order ord-1 is stuck in PROCESSING after the kill at after-charge (plan 0123456789ab)",
        details: {
          source: "outage-generator",
          outage: 0,
          order_id: "ord-1",
          plan_hash: HASH,
          status: "PROCESSING",
          killed: true,
          point: "after-charge",
        },
      },
      "the crash point is remembered from the outage's first line",
    );
    const picked = route({ event: "double_picked", outage: 1, plan_hash: OTHER_HASH, order_id: "ord-2", status: "DONE", killed: true });
    assert.equal(
      picked?.message,
      "order ord-2 was picked by two legacy workers at once; the other one ended it DONE (plan fedcba987654)",
    );
    assert.equal(picked?.details.point, undefined, "no crash point is made up");
    assert.equal(picked?.details.order_id, "ord-2");
  });

  it("says what each disruption did to the payment service", () => {
    const route = chaosRouter();
    route({ event: "outage_started", outage: 0, plan_hash: HASH, plan: { point: "after-email" }, order_id: "ord-1" });
    const down = route({
      event: "disruption_started",
      outage: 0,
      plan_hash: HASH,
      kind: "payments-down",
      duration_ms: 600_000,
      payments: { down: true, search_lag_ms: 2000 },
    });
    assert.equal(down?.message, "the payment service is down for 10 min (plan 0123456789ab)");
    assert.deepEqual(down?.details, {
      source: "outage-generator",
      outage: 0,
      plan_hash: HASH,
      kind: "payments-down",
      duration_ms: 600_000,
      point: "after-email",
      search_lag_ms: 2000,
    });
    const lag = route({
      event: "disruption_started",
      plan_hash: HASH,
      kind: "search-lag",
      duration_ms: 600_000,
      payments: { down: false, search_lag_ms: 1_200_000 },
    });
    assert.equal(lag?.message, "payment search lags 20 min behind for 10 min (plan 0123456789ab)");
    const back = route({ event: "payments_restored", plan_hash: HASH, kind: "search-lag", payments: { down: false, search_lag_ms: 2000 } });
    assert.equal(back?.message, "the payment service is back: up, search lag 2 s (plan 0123456789ab)");
    const startup = route({ event: "payments_restored", reason: "startup", payments: { down: false, search_lag_ms: 2000 } });
    assert.equal(startup?.message, "the payment service is up, search lag 2 s (startup)");
    assert.equal(startup?.details.reason, "startup");
    const down2 = route({ event: "outage_started", plan_hash: OTHER_HASH, plan: { point: "after-reserve" }, disruption: { kind: "payments-down", durationMs: 60_000 } });
    assert.equal(
      down2?.message,
      "outage: a legacy worker takes order (order unknown), to be SIGKILLed at after-reserve (plan fedcba987654); then the payment service goes down for 1 min",
    );
  });

  it("hands only the routed lines of the generator's stdout to the night's log, with role chaos", () => {
    const written: { role: string; event: string; message: string; details?: Record<string, unknown> }[] = [];
    const shift: ShiftLog = (role, event, message, details) => {
      written.push({ role, event, message, details });
    };
    const handle = chaosLineHandler(shift);
    handle("not JSON at all");
    handle(JSON.stringify({ event: "outage_scheduled", plan_hash: HASH }));
    handle(JSON.stringify({ event: "order_stuck", plan_hash: HASH, order_id: "ord-9", status: "PROCESSING" }));
    assert.deepEqual(
      written.map((line) => [line.role, line.event, line.details?.order_id]),
      [["chaos", "order_stuck", "ord-9"]],
    );
  });
});

/** Stub children, written as plain `.mjs` scripts so they start fast. */
const STUBS = {
  // Counts its runs in a file; dies with exit code 3 for the first `dieTimes`, then stays up until SIGTERM.
  flaky: `import { existsSync, readFileSync, writeFileSync } from "node:fs";
const [counter, dieTimes] = process.argv.slice(2);
const run = (existsSync(counter) ? Number(readFileSync(counter, "utf8")) : 0) + 1;
writeFileSync(counter, String(run));
process.stdout.write("run " + run + " on stdout\\n");
process.stderr.write("run " + run + " on stderr\\n");
if (run <= Number(dieTimes)) {
  process.exitCode = 3;
} else {
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1000);
}
`,
  // Prints the file it is given, then stays up until SIGTERM.
  printer: `import { readFileSync } from "node:fs";
process.stdout.write(readFileSync(process.argv[2], "utf8"));
process.on("SIGTERM", () => process.exit(0));
setInterval(() => {}, 1000);
`,
  // Says it is up, and ignores SIGTERM.
  stubborn: `process.on("SIGTERM", () => {});
process.stdout.write("up\\n");
setInterval(() => {}, 1000);
`,
  // Prints two lines on stdout and one on stderr, then exits.
  chatty: `process.stdout.write("one\\ntwo\\n");
process.stderr.write("oops\\n");
`,
  // Starts a grandchild, says its pid, and stays up.
  parent: `import { spawn } from "node:child_process";
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
process.stdout.write(JSON.stringify({ grandchild: grandchild.pid }) + "\\n");
setInterval(() => {}, 1000);
`,
  // Writes what Node writes when the services cannot listen, a warning and a stack frame included, and exits with code 1.
  dying: [
    "process.stderr.write([",
    '  "(node:1) ExperimentalWarning: Type Stripping is an experimental feature and might change at any time",',
    '  "(Use `node --trace-warnings ...` to show where the warning was created)",',
    '  "file:///C:/afterlife/services/start-all.ts:109",',
    '  "",',
    `  ${JSON.stringify(EACCES)},`,
    '  "    at Server.setupListenHandle [as _listen2] (node:net:1904:21)",',
    '  "Node.js v22.18.0",',
    '].join("\\n") + "\\n");',
    "process.exitCode = 1;",
    "",
  ].join("\n"),
} as const;

describe("night-shift's children", () => {
  let dir: string;
  let runsDir: string;
  const script = (name: keyof typeof STUBS): string => join(dir, `${name}.mjs`);
  const spec = (name: string, stub: keyof typeof STUBS, args: string[] = [], extra: Partial<ChildSpec> = {}): ChildSpec => ({
    name,
    label: `the ${name} child`,
    args: [script(stub), ...args],
    env: stubEnv(),
    cwd: dir,
    ...extra,
  });

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-night-shift-"));
    runsDir = join(dir, "runs");
    for (const [name, text] of Object.entries(STUBS)) {
      writeFileSync(join(dir, `${name}.mjs`), text);
    }
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  it("appends a child's stdout and stderr to runs/<name>.log and hands each stdout line on", async () => {
    const lines: string[] = [];
    const running = startChild(spec("chatty", "chatty", [], { onLine: (line) => lines.push(line) }), {
      runsDir,
      platform: process.platform,
      nowMs: 0,
    });
    assert.deepEqual(await running.exited, { code: 0, signal: null });
    assert.deepEqual(lines, ["one", "two"]);
    const log = readFileSync(childLogPath(runsDir, "chatty"), "utf8").split("\n").filter((line) => line !== "");
    assert.deepEqual([...log].sort(), ["one", "oops", "two"]);
  });

  it("keeps a line that could not be passed on, and says so in the child's log", async () => {
    const running = startChild(
      spec("chatty", "chatty", [], {
        onLine: () => {
          throw new Error("the router broke");
        },
      }),
      { runsDir, platform: process.platform, nowMs: 0 },
    );
    await running.exited;
    const log = readFileSync(childLogPath(runsDir, "chatty"), "utf8");
    assert.match(log, /one\nnight-shift could not pass on the line above: the router broke\n/);
  });

  it("settles a child that could not start", async () => {
    const running = startChild(spec("lost", "chatty", [], { cwd: join(dir, "no-such-folder") }), {
      runsDir,
      platform: process.platform,
      nowMs: 0,
    });
    const exit = await running.exited;
    assert.notEqual(exit.code, 0);
  });

  it("kills a child together with the process it started", async () => {
    const seen: { grandchild?: number } = {};
    const running = startChild(
      spec("parent", "parent", [], {
        onLine: (line) => {
          const pid = parseJsonLine(line)?.grandchild;
          if (typeof pid === "number") {
            seen.grandchild = pid;
          }
        },
      }),
      { runsDir, platform: process.platform, nowMs: 0 },
    );
    await waitFor(async () => seen.grandchild !== undefined, 15_000);
    const pid = seen.grandchild;
    assert.ok(pid !== undefined);
    assert.equal(isAlive(pid), true);
    await killProcessTree(running.child);
    await running.exited;
    await waitFor(async () => !isAlive(pid), 15_000);
    await killProcessTree(running.child);
  });

  it("asks a child to stop with SIGTERM, except on Windows, where only the console's Ctrl+C asks", () => {
    assert.equal(politeStopSignal("linux"), "SIGTERM");
    assert.equal(politeStopSignal("darwin"), "SIGTERM");
    assert.equal(politeStopSignal("win32"), undefined);
  });

  it("restarts a child each time it dies, after a capped backoff, and logs every death and restart", async () => {
    const counter = join(dir, "runs.txt");
    const stop = new AbortController();
    const entries: LogEntry[] = [];
    const shift = nightShiftLog(runsDir, "UTC", DEFAULT_NIGHT_AT_MS);
    const shifting = runNightShift({
      children: [spec("flaky", "flaky", [counter, "2"])],
      runsDir,
      policy: { baseMs: 10, capMs: 15, healthyAfterMs: 60_000 },
      graceMs: 300,
      signal: stop.signal,
      shift,
      log: (entry) => entries.push(entry),
    });
    // Every line the test asserts on below, run 3's stderr included, is in the log before the shift stops the child.
    const everyLine = [1, 2, 3].flatMap((run) => [`run ${run} on stdout`, `run ${run} on stderr`]);
    await waitFor(async () => logHolds(childLogPath(runsDir, "flaky"), everyLine), 30_000);
    stop.abort();
    assert.deepEqual(await shifting, { starts: { flaky: 3 } });

    const records = nightRecords(runsDir);
    const deaths = records.filter((record) => record.event === "child_died");
    assert.deepEqual(
      deaths.map((death) => [death.role, death.child, death.exit_code, death.restart_in_ms]),
      [
        ["night-shift", "flaky", 3, 10],
        ["night-shift", "flaky", 3, 15],
      ],
    );
    // The flaky child says nothing like an error on stderr, so its last line there is the cause.
    assert.match(deaths[0].message, /^the flaky child died \(exit code 3\) after [\d.]+ m?s: run 1 on stderr; starting it again in 10 ms$/);
    assert.deepEqual(
      deaths.map((death) => death.cause),
      ["run 1 on stderr", "run 2 on stderr"],
    );
    const restarts = records.filter((record) => record.event === "child_restarted");
    assert.deepEqual(
      restarts.map((restart) => restart.restarts),
      [1, 2],
    );
    assert.match(restarts[1].message, /^restarted the flaky child \(pid \d+\); restart 2$/);

    const log = readFileSync(childLogPath(runsDir, "flaky"), "utf8");
    for (const line of everyLine) {
      assert.ok(log.includes(line), log);
    }
    assert.equal(entries.filter((entry) => entry.event === "child_started").length, 3);
    assert.ok(entries.some((entry) => entry.event === "night_shift_stopping"));
  });

  it("starts the next child once the one before is ready, and routes the outage generator's lines to the night's log", async () => {
    const lines = join(dir, "outage-lines.txt");
    writeFileSync(
      lines,
      [
        JSON.stringify({ service: "outage-generator", event: "outage_scheduled", outage: 0, wait_ms: 10, plan_hash: HASH }),
        JSON.stringify({
          service: "outage-generator",
          event: "outage_started",
          outage: 0,
          plan_hash: HASH,
          plan: { jobId: "legacy", point: "after-charge", seed: 5 },
          disruption: { kind: "payments-down", durationMs: 600_000 },
          order_id: "ord-1",
        }),
        JSON.stringify({ service: "outage-generator", event: "worker_killed", outage: 0, plan_hash: HASH, order_id: "ord-1", point: "after-charge", pid: 4242 }),
        "not JSON at all",
        JSON.stringify({ service: "outage-generator", event: "order_stuck", outage: 0, plan_hash: HASH, order_id: "ord-1", status: "PROCESSING", killed: true }),
        JSON.stringify({ service: "outage-generator", event: "disruption_started", outage: 0, plan_hash: HASH, kind: "payments-down", duration_ms: 600_000 }),
        JSON.stringify({ service: "outage-generator", event: "payments_restored", outage: 0, plan_hash: HASH, kind: "payments-down", payments: { down: false, search_lag_ms: 0 } }),
        "",
      ].join("\n"),
    );
    const stop = new AbortController();
    const entries: LogEntry[] = [];
    const shift = nightShiftLog(runsDir, "UTC", DEFAULT_NIGHT_AT_MS);
    const shifting = runNightShift({
      children: [
        spec("outage", "printer", [lines], { onLine: chaosLineHandler(shift), ready: async () => true }),
        spec("quiet", "printer", [join(dir, "chatty.mjs")]),
      ],
      runsDir,
      policy: { baseMs: 10, capMs: 10, healthyAfterMs: 60_000 },
      graceMs: 300,
      signal: stop.signal,
      shift,
      log: (entry) => entries.push(entry),
    });
    const chaosRecords = (): LogRecord[] => nightRecords(runsDir).filter((record) => record.role === "chaos");
    await waitFor(async () => chaosRecords().length >= 5, 30_000);
    await waitFor(async () => entries.filter((entry) => entry.event === "child_started").length >= 2, 30_000);
    stop.abort();
    await shifting;

    const chaos = chaosRecords();
    assert.equal(nightRecords(runsDir)[0]?.event, "child_waiting", "night-shift says it waits for the outage child to be ready");
    assert.deepEqual(
      chaos.map((record) => [record.role, record.event]),
      [
        ["chaos", "outage_started"],
        ["chaos", "worker_killed"],
        ["chaos", "order_stuck"],
        ["chaos", "disruption_started"],
        ["chaos", "payments_restored"],
      ],
    );
    const stuck = chaos[2];
    assert.equal(stuck.message, "order ord-1 is stuck in PROCESSING after the kill at after-charge (plan 0123456789ab)");
    assert.equal(stuck.order_id, "ord-1");
    assert.equal(stuck.plan_hash, HASH);
    assert.equal(stuck.point, "after-charge");
    const log = readFileSync(childLogPath(runsDir, "outage"), "utf8");
    assert.ok(log.includes("not JSON at all") && log.includes("outage_scheduled"), "every line is in the child's own log");
    assert.deepEqual(
      entries.filter((entry) => ["child_started", "child_ready"].includes(String(entry.event))).map((entry) => [entry.event, entry.child]),
      [
        ["child_started", "outage"],
        ["child_ready", "outage"],
        ["child_started", "quiet"],
      ],
    );
  });

  it("carries the crew's night_skipped line from its stdout into the night's log, and every line into the crew's own log", async () => {
    const lines = join(dir, "crew-lines.txt");
    const off: SchedulerConfig = { sweepEveryMs: 30 * 60_000, tickMs: 60_000, nightAtMs: DEFAULT_NIGHT_AT_MS, catchUp: false };
    writeFileSync(
      lines,
      [
        JSON.stringify({ service: "scheduler", event: "scheduler_started", sweepEveryMs: off.sweepEveryMs, catchUp: false }),
        JSON.stringify(nightSkippedEntry(Date.UTC(2026, 11, 19, 17, 42), off)),
        JSON.stringify({ service: "scheduler", event: "tick", queued: 1, ran: 1 }),
        "",
      ].join("\n"),
    );
    const stop = new AbortController();
    const shift = nightShiftLog(runsDir, "UTC", DEFAULT_NIGHT_AT_MS);
    const shifting = runNightShift({
      children: [spec("crew", "printer", [lines], { onLine: crewLineHandler(shift, "UTC") })],
      runsDir,
      policy: { baseMs: 10, capMs: 10, healthyAfterMs: 60_000 },
      graceMs: 300,
      signal: stop.signal,
      shift,
      log: () => undefined,
    });
    const fromScheduler = (): LogRecord[] => nightRecords(runsDir).filter((record) => record.role === "scheduler");
    await waitFor(async () => fromScheduler().length >= 1, 30_000);
    await waitFor(async () => readIfThere(childLogPath(runsDir, "crew")).includes('"event":"tick"'), 30_000);
    stop.abort();
    await shifting;

    const [skipped, ...others] = fromScheduler();
    assert.deepEqual(others, [], "only night_skipped is carried");
    assert.equal(skipped?.event, "night_skipped");
    assert.equal(
      skipped?.message,
      "the night of 2026-12-19 is skipped: its window had begun before the shift started (NIGHT_CATCH_UP=off); the next night runs at 02:00 UTC",
    );
    assert.equal(skipped?.skipped_night, "2026-12-19");
    assert.equal(skipped?.next_night_at, "2026-12-20T02:00:00.000Z");
    const log = readFileSync(childLogPath(runsDir, "crew"), "utf8");
    assert.ok(log.includes("scheduler_started") && log.includes("night_skipped"), "every line is in the crew's own log");
  });

  it("kills at once a child that will not stop when the stop is forced", async () => {
    const stop = new AbortController();
    const force = new AbortController();
    const entries: LogEntry[] = [];
    const shifting = runNightShift({
      children: [spec("stubborn", "stubborn")],
      runsDir,
      policy: { baseMs: 10, capMs: 10, healthyAfterMs: 60_000 },
      graceMs: 10 * 60_000,
      signal: stop.signal,
      force: force.signal,
      shift: () => undefined,
      log: (entry) => entries.push(entry),
    });
    await waitFor(async () => readIfThere(childLogPath(runsDir, "stubborn")).includes("up"), 30_000);
    const started = Date.now();
    stop.abort();
    force.abort();
    assert.deepEqual(await shifting, { starts: { stubborn: 1 } });
    assert.ok(Date.now() - started < 60_000, "the ten-minute grace time was cut short");
    assert.ok(entries.some((entry) => entry.event === "child_killed" && entry.child === "stubborn"));
  });

  it("starts nothing once stopped", async () => {
    const summary = await runNightShift({
      children: [spec("flaky", "flaky", [join(dir, "never.txt"), "0"])],
      runsDir,
      policy: { baseMs: 10, capMs: 10, healthyAfterMs: 60_000 },
      graceMs: 10,
      signal: AbortSignal.abort(),
      shift: () => undefined,
      log: () => undefined,
    });
    assert.deepEqual(summary, { starts: {} });
    assert.equal(existsSync(join(dir, "never.txt")), false);
  });

  it("starts nothing against services that are not up, however long they take, and says why it is still waiting", async () => {
    const marker = join(dir, "ready.txt");
    const stop = new AbortController();
    const entries: LogEntry[] = [];
    const shifting = runNightShift({
      children: [spec("services", "dying", [], { ready: async () => existsSync(marker) }), spec("next", "stubborn")],
      runsDir,
      policy: { baseMs: 10, capMs: 20, healthyAfterMs: 60_000 },
      graceMs: 300,
      signal: stop.signal,
      shift: nightShiftLog(runsDir, "UTC", DEFAULT_NIGHT_AT_MS),
      log: (entry) => entries.push(entry),
      readyPollMs: 10,
      waitReportMs: 100,
    });
    const started = (child: string): boolean => entries.some((entry) => entry.event === "child_started" && entry.child === child);
    await waitFor(async () => nightRecords(runsDir).some((record) => record.event === "child_still_waiting" && record.cause === EACCES), 30_000);
    assert.equal(started("next"), false, "nothing starts against services that are not up");
    writeFileSync(marker, "up\n");
    await waitFor(async () => started("next"), 30_000);
    stop.abort();
    await shifting;

    const records = nightRecords(runsDir);
    assert.equal(records[0]?.event, "child_waiting");
    assert.equal(records[0]?.message, "waiting for the services child to answer before starting the others");
    assert.equal(records.filter((record) => record.event === "child_waiting").length, 1);
    const death = records.find((record) => record.event === "child_died");
    assert.equal(death?.cause, EACCES, "Node's warning and stack frame are not the cause");
    assert.match(
      String(death?.message),
      /^the services child died \(exit code 1\) after [\d.]+ m?s: Error: listen EACCES: permission denied 127\.0\.0\.1:4500; starting it again in \d+ ms$/,
    );
    const waiting = records.find((record) => record.event === "child_still_waiting" && record.cause === EACCES);
    assert.match(
      String(waiting?.message),
      /^still waiting for the services child after [\d.]+ m?s, before starting the others; its last death: Error: listen EACCES: permission denied 127\.0\.0\.1:4500 \(exit code 1\)$/,
    );
    assert.ok(records.some((record) => record.event === "child_ready"));
    assert.ok(readFileSync(childLogPath(runsDir, "services"), "utf8").includes("ExperimentalWarning"), "the child's log keeps every line");
  });

  it("stops while it waits for a child, and starts nothing more", async () => {
    const stop = new AbortController();
    const entries: LogEntry[] = [];
    const shifting = runNightShift({
      children: [spec("services", "stubborn", [], { ready: async () => false }), spec("next", "stubborn")],
      runsDir,
      policy: { baseMs: 10, capMs: 10, healthyAfterMs: 60_000 },
      graceMs: 300,
      signal: stop.signal,
      shift: nightShiftLog(runsDir, "UTC", DEFAULT_NIGHT_AT_MS),
      log: (entry) => entries.push(entry),
      readyPollMs: 10,
    });
    await waitFor(async () => nightRecords(runsDir).some((record) => record.event === "child_waiting"), 30_000);
    stop.abort();
    assert.deepEqual(await shifting, { starts: { services: 1 } });
    assert.equal(
      entries.some((entry) => entry.event === "child_started" && entry.child === "next"),
      false,
    );
  });
});

describe("waiting for the services", () => {
  const closed = {
    payments: "http://127.0.0.1:1",
    inventory: "http://127.0.0.1:1",
    shipping: "http://127.0.0.1:1",
    mail: "http://127.0.0.1:1",
  };

  it("says yes once every service answers, and no while any does not", async () => {
    const fixture = await startShopFixture();
    try {
      assert.equal(await servicesAnswer(fixture.urls), true);
      assert.equal(await servicesAnswer({ ...fixture.urls, mail: closed.mail }), false);
    } finally {
      await fixture.close();
    }
    assert.equal(await servicesAnswer(closed), false);
  });
});

describe("the service ports, before anything starts", () => {
  let held: Server;
  let port: number;

  beforeEach(async () => {
    held = createServer();
    // Never a port fetch refuses: that would be named before any port is bound.
    port = await listen(held, 0);
  });

  afterEach(async () => {
    await new Promise<void>((resolveClose) => held.close(() => resolveClose()));
  });

  it("binds each port and lets it go, and names the first one that cannot be bound", async () => {
    assert.deepEqual(servicePorts(4100), [4100, 4101, 4102, 4103]);
    assert.equal(await tryBind(0), undefined, "a free port binds");
    const problem = await tryBind(port);
    assert.equal(problem?.port, port);
    assert.equal(problem?.code, "EADDRINUSE");
    assert.deepEqual(await firstPortProblem([0, port, 0]), problem);
    assert.equal(await firstPortProblem([]), undefined);
  });

  it("says which port, why, and how to fix it, with the netsh command for EACCES on Windows", () => {
    const denied = { port: 4500, code: "EACCES", message: "listen EACCES: permission denied 127.0.0.1:4500" };
    const windows = portProblemMessage(denied, "win32");
    assert.equal(
      windows,
      "night-shift cannot start: the services need port 4500 on 127.0.0.1, and binding it failed with EACCES (listen EACCES: permission denied 127.0.0.1:4500). " +
        "Set SERVICES_BASE_PORT to a port where it and the three after it are free, for example SERVICES_BASE_PORT=5100. " +
        `Windows reserves some port ranges for itself; \`${WINDOWS_EXCLUDED_PORTS_COMMAND}\` lists them.`,
    );
    assert.doesNotMatch(portProblemMessage(denied, "linux"), /netsh/);
    const taken = portProblemMessage({ port: 4100, code: "EADDRINUSE", message: "listen EADDRINUSE" }, "win32");
    assert.match(taken, /port 4100 .* EADDRINUSE .* SERVICES_BASE_PORT .* Another program, or another night-shift, is listening there\.$/);
    assert.doesNotMatch(taken, /netsh/);
  });

  it("refuses a port fetch refuses to connect to, before it binds any port", async () => {
    // The held port would fail to bind, but the bad port is named first: nothing is bound before it is refused.
    assert.deepEqual(await firstPortProblem([0, port, 6000]), badPortProblem(6000));
    assert.deepEqual(badPortProblem(10080), {
      port: 10080,
      code: BAD_PORT_CODE,
      message: "fetch refuses to connect to it: it is a bad port in the Fetch standard",
    });
    assert.equal(
      await checkServicePorts(5997, "win32"),
      "night-shift cannot start: the services need port 6000 on 127.0.0.1, which fetch refuses to connect to (a bad port in the Fetch standard), so nothing in the shop could reach a service there. " +
        "Set SERVICES_BASE_PORT to a port where it and the three after it are free, for example SERVICES_BASE_PORT=5100.",
    );
  });
});

describe("why a child died", () => {
  it("shows a large exit code on Windows as signed", () => {
    assert.equal(signedExitCode(4_294_967_295, "win32"), -1);
    assert.equal(signedExitCode(2 ** 31, "win32"), -(2 ** 31));
    assert.equal(signedExitCode(2 ** 31 - 1, "win32"), 2 ** 31 - 1);
    assert.equal(signedExitCode(4_294_967_295, "linux"), 4_294_967_295);
    assert.equal(signedExitCode(null, "win32"), null);
    assert.equal(exitText({ code: 4_294_967_295, signal: null }, "win32"), "exit code -1");
    assert.equal(exitText({ code: 1, signal: null }, "win32"), "exit code 1");
  });

  it("leaves Node's warnings, stack frames and blank lines out of a child's stderr", () => {
    for (const noise of [
      "(node:4242) ExperimentalWarning: Type Stripping is an experimental feature and might change at any time",
      "(Use `node --trace-warnings ...` to show where the warning was created)",
      "    at Server.setupListenHandle [as _listen2] (node:net:1904:21)",
      "",
      "   ",
    ]) {
      assert.equal(isStderrNoise(noise), true, noise);
    }
    assert.equal(isStderrNoise("Error: listen EACCES: permission denied 127.0.0.1:4500"), false);
  });

  it("takes the first error line of the tail as the cause, else its last line", () => {
    const crash = [
      "file:///C:/afterlife/services/start-all.ts:109",
      "  closeOnSignals(await startAllFromEnv());",
      "Error: listen EACCES: permission denied 127.0.0.1:4500",
      "  code: 'EACCES',",
      "Node.js v22.18.0",
    ];
    assert.equal(deathCause(crash), "Error: listen EACCES: permission denied 127.0.0.1:4500");
    assert.equal(deathCause(["RangeError [ERR_OUT_OF_RANGE]: the value is out of range"]), "RangeError [ERR_OUT_OF_RANGE]: the value is out of range");
    assert.equal(deathCause(["something odd", "  the last words  "]), "the last words");
    assert.equal(deathCause([]), undefined);
    const long = deathCause([`Error: ${"x".repeat(400)}`]) ?? "";
    assert.equal(long.length, 300);
    assert.ok(long.endsWith("..."));
  });

  it("puts the cause in the death line, and the last death in the still-waiting line", () => {
    assert.equal(
      deathMessage("the services", "exit code 1", 334, "Error: listen EACCES: permission denied 127.0.0.1:4500", 1000),
      "the services died (exit code 1) after 334 ms: Error: listen EACCES: permission denied 127.0.0.1:4500; starting it again in 1 s",
    );
    assert.equal(deathMessage("the crew", "signal SIGKILL", 90_000, undefined, 2000), "the crew died (signal SIGKILL) after 1.5 min; starting it again in 2 s");
    assert.equal(
      stillWaitingMessage("the services", 120_000, { exit: "exit code 1", cause: "Error: listen EACCES" }),
      "still waiting for the services after 2 min, before starting the others; its last death: Error: listen EACCES (exit code 1)",
    );
    assert.equal(
      stillWaitingMessage("the services", 60_000, undefined),
      "still waiting for the services after 1 min, before starting the others; it has not died",
    );
  });
});

describe("the crew's scheduler's lines in the night's log", () => {
  /** NIGHT_AT 00:45 UTC is 06:15 IST. */
  const off: SchedulerConfig = { sweepEveryMs: 30 * 60_000, tickMs: 60_000, nightAtMs: parseNightAt("00:45"), catchUp: false };
  /** 23:12:10 IST on Dec 19: inside the window of the night of Dec 19, which opened at 06:15 IST that morning. */
  const shiftStart = Date.UTC(2026, 11, 19, 17, 42, 10);

  it("writes the scheduler's night_skipped line readably, to the night that will cover the shift, and nothing else of the crew's", () => {
    const dir = mkdtempSync(join(tmpdir(), "afterlife-night-shift-skipped-"));
    try {
      const at = new Date(shiftStart).toISOString();
      const handle = crewLineHandler(nightShiftLog(dir, "Asia/Kolkata", off.nightAtMs, () => at), "Asia/Kolkata");
      handle(JSON.stringify({ service: "scheduler", event: "scheduler_started", catchUp: false }));
      handle(JSON.stringify({ service: "scheduler", event: "tick", queued: 1 }));
      handle("not JSON at all");
      handle(JSON.stringify({ service: "resurrector", event: "night_skipped", night: "2026-12-19" }));
      handle(JSON.stringify(nightSkippedEntry(shiftStart, off)));
      const message =
        "the night of 2026-12-19 is skipped: its window had begun before the shift started (NIGHT_CATCH_UP=off); the next night runs at 06:15 IST";
      assert.equal(readFileSync(nightLogPaths(dir).text, "utf8"), `23:12:10  scheduler  ${message}\n`);
      assert.deepEqual(nightRecords(dir), [
        {
          at,
          night: "2026-12-20",
          role: "scheduler",
          event: "night_skipped",
          message,
          source: "scheduler",
          skipped_night: "2026-12-19",
          night_catch_up: "off",
          next_night: "2026-12-20",
          next_night_at: "2026-12-20T00:45:00.000Z",
          first_run_at: at,
        },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads the next night's time in the zone it is given, and makes up nothing a line leaves out", () => {
    const route = crewRouter("UTC");
    assert.equal(
      route(nightSkippedEntry(shiftStart, off))?.message,
      "the night of 2026-12-19 is skipped: its window had begun before the shift started (NIGHT_CATCH_UP=off); the next night runs at 00:45 UTC",
    );
    assert.equal(route({ service: "scheduler", event: "tick" }), undefined);
    assert.equal(route({ event: "night_skipped", night: "2026-12-19" }), undefined, "only the scheduler's line");
    assert.deepEqual(skippedNightLine({ service: "scheduler", event: "night_skipped" }, "UTC"), {
      event: "night_skipped",
      message:
        "the night of (night unknown) is skipped: its window had begun before the shift started (NIGHT_CATCH_UP=off); the next night runs at the next NIGHT_AT",
      details: { source: "scheduler", night_catch_up: "off" },
    });
  });
});

describe("every outcome of an outage in the night's log", () => {
  it("says when an outage missed, failed, or could not disrupt or restore the payment service", () => {
    const route = chaosRouter();
    route({ event: "outage_started", outage: 3, plan_hash: HASH, plan: { point: "after-charge" }, order_id: "ord_1_000049" });
    const missed = route({ event: "crash_point_not_reached", outage: 3, plan_hash: HASH, order_id: "ord_1_000049", point: "after-charge", pid: 7, exit_code: 0, exit_signal: null });
    assert.equal(missed?.message, "the outage missed: the legacy worker on order ord_1_000049 exited (exit code 0) before the kill at after-charge (plan 0123456789ab)");
    assert.deepEqual(missed?.details, { source: "outage-generator", outage: 3, order_id: "ord_1_000049", plan_hash: HASH, pid: 7, point: "after-charge" });
    const escaped = route({ event: "order_escaped", outage: 3, plan_hash: HASH, order_id: "ord_1_000049", status: "DONE", killed: false });
    assert.equal(escaped?.message, "the outage missed: order ord_1_000049 finished (DONE) before the kill at after-charge (plan 0123456789ab)");
    assert.equal(escaped?.details.point, "after-charge");
    const gone = route({ event: "order_escaped", plan_hash: HASH, order_id: "ord_2", status: null, killed: false });
    assert.equal(gone?.message, "the outage missed: order ord_2 is gone, not stuck, after the outage at after-charge (plan 0123456789ab)");
    const why = route({ event: "order_escaped", plan_hash: HASH, order_id: "ord_13_000003", status: "FAILED", killed: false, reason: "fetch failed" });
    assert.equal(
      why?.message,
      "the outage missed: order ord_13_000003 finished (FAILED) before the kill at after-charge (plan 0123456789ab): fetch failed",
    );
    assert.equal(why?.details.reason, "fetch failed", "the worker's reason is kept in the night log");
    const exitedWhy = route({ event: "crash_point_not_reached", plan_hash: HASH, order_id: "ord_13_000003", exit_code: 0, exit_signal: null, reason: "fetch failed" });
    assert.equal(
      exitedWhy?.message,
      "the outage missed: the legacy worker on order ord_13_000003 exited (exit code 0) before the kill at after-charge (plan 0123456789ab): fetch failed",
    );
    const failed = route({ event: "outage_failed", outage: 4, plan_hash: OTHER_HASH, point: "after-email", error: "no PENDING order within 300000 ms" });
    assert.equal(failed?.message, "the outage failed at after-email (plan fedcba987654): no PENDING order within 300000 ms");
    assert.equal(failed?.details.error, "no PENDING order within 300000 ms");
    const failedOn = route({ event: "outage_failed", plan_hash: OTHER_HASH, order_id: "ord_3", point: "after-email", error: "the job did not reach its crash point" });
    assert.equal(failedOn?.message, "the outage on order ord_3 failed at after-email (plan fedcba987654): the job did not reach its crash point");
    const disrupt = route({ event: "disruption_failed", plan_hash: HASH, kind: "payments-down", error: "fetch failed" });
    assert.equal(disrupt?.message, "could not disrupt the payment service (payments-down, plan 0123456789ab): fetch failed");
    const restore = route({ event: "payments_restore_failed", plan_hash: HASH, kind: "search-lag", error: "fetch failed" });
    assert.equal(restore?.message, "could not put the payment service back (plan 0123456789ab): fetch failed");
    const atStartup = route({ event: "payments_restore_failed", reason: "startup" });
    assert.equal(atStartup?.message, "could not put the payment service back (startup): no error given");
  });

  it("says when an outage tries another order because another worker took the last one first, keeping both order ids", () => {
    const route = chaosRouter();
    route({ event: "outage_started", outage: 3, plan_hash: HASH, plan: { point: "before-done" }, order_id: "ord_1_000899" });
    const retried = route({
      service: "outage-generator",
      event: "outage_retried",
      outage: 3,
      plan_hash: HASH,
      attempt: 2,
      taken_order_id: "ord_1_000899",
      order_id: "ord_1_000900",
    });
    assert.equal(
      retried?.message,
      "another legacy worker took order ord_1_000899 first; the outage tries order ord_1_000900 instead, attempt 2, to be SIGKILLed at before-done (plan 0123456789ab)",
    );
    assert.deepEqual(retried?.details, {
      source: "outage-generator",
      outage: 3,
      order_id: "ord_1_000900",
      plan_hash: HASH,
      attempt: 2,
      taken_order_id: "ord_1_000899",
      point: "before-done",
    });
    const bare = route({ event: "outage_retried", order_id: "ord_2" });
    assert.equal(
      bare?.message,
      "another legacy worker took order (order unknown) first; the outage tries order ord_2 instead, to be SIGKILLed at an unknown crash point (plan unknown)",
    );
  });
});

describe("a shift that crosses midnight UTC", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-night-shift-midnight-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it("reports every outage and resurrection of its shift at NIGHT_AT, and none of the shift before", async () => {
    const dirs = factDirs(root);
    const config: SchedulerConfig = { sweepEveryMs: 2 * HOUR, tickMs: HOUR, nightAtMs: DEFAULT_NIGHT_AT_MS, catchUp: true };
    const stop = new AbortController();
    const virtual = virtualClock(Date.UTC(2026, 11, 18, 1, 0));
    const giveUpAt = Date.UTC(2026, 11, 19, 6, 0);
    const clock: LoopClock = {
      now: virtual.now,
      sleep: (ms, signal) => {
        if (virtual.now() >= giveUpAt) {
          stop.abort();
        }
        return virtual.sleep(ms, signal);
      },
    };
    const at = (): string => new Date(clock.now()).toISOString();
    const chaos = chaosLineHandler(nightShiftLog(dirs.runs, "UTC", config.nightAtMs, at));
    const cycles: { night: string; at: string }[] = [];
    const reports = new Map<string, NightFacts>();
    const runners: SchedulerRunners = {
      sweepCycle: async (night) => {
        const index = cycles.length;
        const ids = { outage: index, plan_hash: String(index).padStart(64, "0"), order_id: `ord_${index}` };
        // An outage just before the cycle kills a legacy worker mid-job and leaves its order stuck...
        chaos(JSON.stringify({ service: "outage-generator", event: "outage_started", ...ids, plan: { point: "after-charge" } }));
        chaos(JSON.stringify({ service: "outage-generator", event: "worker_killed", ...ids, point: "after-charge", pid: 1000 + index }));
        chaos(JSON.stringify({ service: "outage-generator", event: "order_stuck", ...ids, status: "PROCESSING", killed: true }));
        // ...and the cycle brings the order back.
        const facts = { resurrected: 1, byClass: { RESUME: 1 }, skipped: 0, failed: 0, deadLettered: 0, moneyProtectedCents: 100 };
        await appendCycleRecord(dirs.morning, night, { at: at(), ...facts, purgatory: [] });
        cycles.push({ night, at: at() });
      },
      night: async (night) => {
        reports.set(night, await gatherFacts(night, dirs, config.nightAtMs));
        if (night === "2026-12-19") {
          stop.abort();
        }
      },
    };
    await runScheduler({ config, store: fileSchedulerStore(join(root, "scheduler.json")), runners, clock, signal: stop.signal, log: () => undefined });

    const shift = cycles.filter((cycle) => cycle.night === "2026-12-19");
    const before = cycles.filter((cycle) => cycle.night === "2026-12-18");
    const midnight = "2026-12-19T00:00:00.000Z";
    assert.ok(shift.some((cycle) => cycle.at < midnight) && shift.some((cycle) => cycle.at >= midnight), JSON.stringify(cycles));
    assert.ok(before.length > 0, JSON.stringify(cycles));
    assert.ok(shift.every((cycle) => cycle.at >= "2026-12-18T02:00:00.000Z" && cycle.at < "2026-12-19T02:00:00.000Z"));

    const report = reports.get("2026-12-19");
    assert.ok(report !== undefined, `the night of Dec 19 ran; nights run: ${[...reports.keys()].join(", ")}`);
    const count = shift.length;
    assert.equal(report.timeOfDeath.outages, count);
    assert.deepEqual(report.timeOfDeath.outcomes, { killed: count, missed: 0, failed: 0, unknown: 0 });
    assert.equal(report.timeOfDeath.workersDied, count);
    assert.equal(report.timeOfDeath.startedAt, shift[0]?.at);
    assert.equal(report.resurrection?.resurrected, count);
    assert.equal(report.resurrection?.moneyProtectedCents, 100 * count);
    assert.equal(report.resurrection?.parts?.cycleCount, count);
    const markdown = coroner.render(report).markdown;
    assert.ok(
      markdown.includes(`${count} outages: ${count} killed a legacy worker mid-job, ${count} left an order stuck; ${count} workers died on the table.`),
      markdown,
    );
    assert.ok(
      markdown.includes(`${count} orders brought back (RESUME ${count}): ${count} by the ${count} sweeps during the shift, and the night's own sweep left no summary.`),
      markdown,
    );

    const earlier = reports.get("2026-12-18");
    assert.equal(earlier?.timeOfDeath.outages, before.length, "the shift before has its own report");
    assert.equal(earlier?.resurrection?.resurrected, before.length);
  });
});
