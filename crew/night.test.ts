import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import type { AgentWorkflowCheckpoint, AgentWorkflowStreamEvent, JsonObject } from "@future-agi/omega-core";
import { crewAgents, NIGHT_STEPS } from "./agents.ts";
import { factDirs, gatherFacts } from "./clerk/facts.ts";
import { nightLogPaths, TEXT_LINE } from "./log.ts";
import {
  checkpointSaver,
  endingOf,
  loggedDetails,
  NIGHT_CRASH_ENV,
  NIGHT_CRASH_POINTS,
  NIGHT_HOLD_ENV,
  nightCrashpoint,
  nightHold,
  nightHoldLine,
  nightMarkerLine,
  nightPaths,
  nightWorkflow,
  parseNightHold,
  parseNightMarker,
  readCheckpoint,
  readNightCrashPoint,
  readNightHoldStep,
  resumeMessage,
  resumePoint,
  runFailure,
  runNight,
  startMessage,
  stepBefore,
  type NightPorts,
  type StepOutput,
} from "./night.ts";

const NIGHT = "2026-12-19";
const NIGHT_MODULE = pathToFileURL(join(import.meta.dirname, "night.ts")).href;

type Call = { step: string; args: unknown[] };
type LogRecord = { at: string; night: string; role: string; event: string; message: string; [key: string]: unknown };

/** Ports that record every call and hand each step's output to the next, as the real ones do. */
function recordingPorts(calls: Call[], overrides: Partial<NightPorts> = {}): NightPorts {
  const record = (step: string, ...args: unknown[]): void => {
    calls.push({ step, args });
  };
  const ports: NightPorts = {
    sweep: async (night) => {
      record("sweep", night);
      return { summary: "swept the shop: no order is stuck", manifest: `morning/manifest-${night}.json`, entries: 0 };
    },
    resurrect: async (night, manifest) => {
      record("resurrect", night, manifest);
      return { summary: "resurrected nobody", resurrected: 0 };
    },
    probe: async (night) => {
      record("probe", night);
      return { summary: "ran 3 crash cells", matrix: `morning/matrix-${night}.json`, cells: 3 };
    },
    operate: async (night, matrix) => {
      record("operate", night, matrix);
      return { summary: "opened pull request #7", status: "operated", job: "naive-omega", prNumber: 7, costUsd: 1.25, red: { at: 2 } };
    },
    gate: async (night, operation) => {
      record("gate", night, operation);
      return { summary: "pull request #7 merged", status: "merged", pr: 7 };
    },
    report: async (night) => {
      record("report", night);
      return { summary: "wrote the Morning Report", markdown: `morning/${night}.md` };
    },
  };
  return { ...ports, ...overrides };
}

function readRecords(root: string): LogRecord[] {
  const { json } = nightLogPaths(join(root, "runs"));
  return readFileSync(json, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogRecord);
}

function readTextLines(root: string): string[] {
  const { text } = nightLogPaths(join(root, "runs"));
  return readFileSync(text, "utf8")
    .split("\n")
    .filter((line) => line !== "");
}

function checkpointAt(nextNodeIds: string[], extra: Partial<AgentWorkflowCheckpoint> = {}): AgentWorkflowCheckpoint {
  return {
    id: "cp",
    phase: "after_superstep",
    superstep: 1,
    createdAt: "2026-12-19T02:00:00.000Z",
    completedNodeIds: [],
    scheduledNodeIds: [],
    matchedEdgeIds: [],
    nextNodeIds,
    state: { input: { night: NIGHT } },
    ...extra,
  };
}

describe("the night's workflow", () => {
  it("is input, the six steps in order, then output, each step a tool step whose tool is its crew member's", () => {
    const workflow = nightWorkflow();
    assert.deepEqual(
      workflow.nodes.map((node) => [node.id, node.kind]),
      [["input", "input"], ...NIGHT_STEPS.map((step) => [step, "tool"]), ["output", "output"]],
    );
    const tools = workflow.nodes.filter((node) => node.kind === "tool").map((node) => node.config?.tool);
    assert.deepEqual(
      tools,
      crewAgents().flatMap((member) => member.spec.tools ?? []),
    );
  });

  it("knows where a checkpoint sits between the steps", () => {
    assert.equal(stepBefore(checkpointAt(["sweep"])), undefined);
    assert.equal(stepBefore(checkpointAt(["resurrect"])), "sweep");
    assert.equal(stepBefore(checkpointAt(["report"])), "gate");
    assert.equal(stepBefore(checkpointAt(["output"])), "report");
    assert.equal(stepBefore(checkpointAt([])), undefined);
  });

  it("picks up from the next step, the failed one, or the start", () => {
    assert.deepEqual(resumePoint(checkpointAt(["probe"])), { step: 3, stepId: "probe" });
    assert.deepEqual(
      resumePoint(
        checkpointAt([], { phase: "failed", scheduledNodeIds: ["probe"], completedNodeIds: ["input", "sweep", "resurrect"] }),
      ),
      { step: 3, stepId: "probe" },
    );
    assert.deepEqual(resumePoint(checkpointAt(["output"])), { step: 6, stepId: null });
    assert.deepEqual(resumePoint(checkpointAt(["input"])), { step: 1, stepId: "sweep" });
    assert.equal(resumeMessage({ step: 2, stepId: "resurrect" }), "picked up again from step 2 of 6");
    assert.equal(resumeMessage({ step: 6, stepId: null }), "picked up again after step 6 of 6");
  });

  it("logs every field of a step's output but its summary, and tells a skipped step from a finished one", () => {
    const output: StepOutput = { summary: "s", status: "skipped", reason: "nobody is red", red: { a: 1 }, list: [1], none: null };
    assert.deepEqual(loggedDetails(output), { status: "skipped", reason: "nobody is red", red: { a: 1 }, list: [1], none: null });
    assert.equal(startMessage(undefined), "the night shift begins: 6 steps");
    assert.equal(startMessage("keyless"), "the night shift begins, keyless: 6 steps");
    assert.equal(endingOf(output), "skipped");
    assert.equal(endingOf({ summary: "s", status: "merged" }), "finished");
    assert.equal(runFailure({ status: "failed", steps: [] }), "the workflow ended failed");
  });
});

describe("crash points between steps", () => {
  it("names one point between every pair of steps, and refuses any other", () => {
    assert.deepEqual(NIGHT_CRASH_POINTS, ["after-sweep", "after-resurrect", "after-probe", "after-operate", "after-gate"]);
    assert.equal(readNightCrashPoint({}), undefined);
    assert.equal(readNightCrashPoint({ [NIGHT_CRASH_ENV]: " " }), undefined);
    assert.equal(readNightCrashPoint({ [NIGHT_CRASH_ENV]: "after-probe" }), "after-probe");
    assert.throws(() => readNightCrashPoint({ [NIGHT_CRASH_ENV]: "after-report" }), RangeError);
  });

  it("prints a marker and waits only at the point the plan names", async () => {
    const written: string[] = [];
    let holds = 0;
    const hooks = {
      env: { [NIGHT_CRASH_ENV]: "after-resurrect" },
      write: (text: string) => {
        written.push(text);
      },
      pid: 42,
      hold: async () => {
        holds += 1;
      },
    };
    await nightCrashpoint("after-sweep", hooks);
    // Read the length, not `deepEqual(written, [])`, which would narrow `written` to never[].
    assert.equal(written.length, 0);
    await nightCrashpoint("after-resurrect", hooks);
    assert.deepEqual(written, ['{"nightCrashpoint":"after-resurrect","pid":42}\n']);
    assert.equal(holds, 1);
    assert.deepEqual(parseNightMarker(written[0].trim()), { nightCrashpoint: "after-resurrect", pid: 42 });
    assert.equal(nightMarkerLine("after-gate", 7), '{"nightCrashpoint":"after-gate","pid":7}\n');
    assert.equal(parseNightMarker('{"crashpoint":"after-reserve","pid":1}'), undefined);
    assert.equal(parseNightMarker("not json"), undefined);
    assert.equal(parseNightMarker('{"nightCrashpoint":"after-nap","pid":1}'), undefined);
  });

  describe("the checkpoint saver", () => {
    let root: string;

    beforeEach(() => {
      root = mkdtempSync(join(tmpdir(), "afterlife-night-saver-"));
    });

    afterEach(() => rmSync(root, { recursive: true, force: true }));

    it("writes every checkpoint, keeps the history, and passes the crash point once the step's checkpoint is on disk", async () => {
      const paths = nightPaths(root, NIGHT);
      const order: string[] = [];
      const saver = checkpointSaver(paths, {
        env: { [NIGHT_CRASH_ENV]: "after-sweep" },
        write: () => {
          order.push(existsSync(paths.checkpoint) ? "marker after the checkpoint" : "marker before the checkpoint");
        },
        hold: async () => {},
      });
      const event = (checkpoint?: AgentWorkflowCheckpoint): AgentWorkflowStreamEvent => ({
        kind: checkpoint === undefined ? "workflow.step.finished" : "workflow.checkpointed",
        timestamp: "2026-12-19T02:00:00.000Z",
        workflowId: "afterlife-night",
        workflowRunId: "run",
        traceId: "trace",
        ...(checkpoint === undefined ? {} : { checkpoint }),
      });
      await saver(event());
      assert.equal(existsSync(paths.checkpoint), false);
      await saver(event(checkpointAt(["sweep"], { id: "cp-0" })));
      await saver(event(checkpointAt(["resurrect"], { id: "cp-1" })));
      assert.deepEqual(order, ["marker after the checkpoint"]);
      assert.equal((await readCheckpoint(paths.checkpoint))?.id, "cp-1");
      const history = readFileSync(paths.history, "utf8").split("\n").filter((line) => line !== "");
      assert.deepEqual(
        history.map((line) => (JSON.parse(line) as AgentWorkflowCheckpoint).id),
        ["cp-0", "cp-1"],
      );
      assert.equal(await readCheckpoint(join(root, "none.json")), undefined);
    });
  });
});

describe("runNight", () => {
  let root: string;
  let clock: number;

  const now = (): string => new Date(Date.UTC(2026, 11, 19, 2, 0, clock++)).toISOString();

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-night-"));
    clock = 0;
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("runs the six steps in order, each fed by the one before, logs every start and end, and never runs a finished night again", async () => {
    const calls: Call[] = [];
    const result = await runNight({ root, night: NIGHT, ports: recordingPorts(calls), now, crash: { env: {} } });
    assert.deepEqual(result, { night: NIGHT, status: "finished" });
    assert.deepEqual(
      calls.map((call) => call.step),
      [...NIGHT_STEPS],
    );
    assert.deepEqual(calls[1].args, [NIGHT, `morning/manifest-${NIGHT}.json`]);
    assert.deepEqual(calls[3].args, [NIGHT, `morning/matrix-${NIGHT}.json`]);
    const operation = calls[4].args[1] as JsonObject;
    assert.equal(operation.prNumber, 7);
    assert.deepEqual(operation.red, { at: 2 });

    const paths = nightPaths(root, NIGHT);
    assert.ok(existsSync(paths.finished));
    assert.ok(existsSync(paths.checkpoint));

    const records = readRecords(root);
    assert.deepEqual(
      records.map((record) => `${record.role} ${record.event}`),
      [
        "night-shift night_started",
        "coroner sweep_started",
        "coroner sweep_finished",
        "resurrector resurrect_started",
        "resurrector resurrect_finished",
        "chaos-lab probe_started",
        "chaos-lab probe_finished",
        "surgeon operate_started",
        "surgeon operate_finished",
        "gatekeeper gate_started",
        "gatekeeper gate_finished",
        "night-clerk report_started",
        "night-clerk report_finished",
        "night-shift night_finished",
      ],
    );
    assert.ok(records.every((record) => record.night === NIGHT));
    const operated = records.find((record) => record.event === "operate_finished");
    assert.equal(operated?.costUsd, 1.25);
    assert.equal(operated?.step, 4);
    assert.equal(operated?.of, 6);
    assert.equal(operated?.message, "opened pull request #7");
    const lines = readTextLines(root);
    assert.equal(lines.length, records.length);
    assert.ok(lines.every((line) => TEXT_LINE.test(line)), lines.join("\n"));
    assert.equal(lines[2], "02:00:02  coroner  swept the shop: no order is stuck");

    const again = await runNight({ root, night: NIGHT, ports: recordingPorts(calls), now, crash: { env: {} } });
    assert.deepEqual(again, { night: NIGHT, status: "already-finished" });
    assert.equal(calls.length, NIGHT_STEPS.length);
    assert.equal(readRecords(root).at(-1)?.event, "night_already_finished");
  });

  it("stops at a failed step, logs the failure, and the next run resumes there without running a finished step again", async () => {
    const calls: Call[] = [];
    let probes = 0;
    const ports = recordingPorts(calls, {
      probe: async (night) => {
        calls.push({ step: "probe", args: [night] });
        probes += 1;
        if (probes === 1) {
          throw new Error("the services did not start");
        }
        return { summary: "ran 3 crash cells", matrix: `morning/matrix-${night}.json` };
      },
    });
    const failed = await runNight({ root, night: NIGHT, ports, now, crash: { env: {} } });
    assert.equal(failed.status, "failed");
    assert.match(failed.error ?? "", /probe/);
    assert.equal(existsSync(nightPaths(root, NIGHT).finished), false);
    const failure = readRecords(root).find((record) => record.event === "probe_failed");
    assert.equal(failure?.role, "chaos-lab");
    assert.equal(failure?.step, 3);
    assert.equal(failure?.error, "the services did not start");
    assert.equal(readRecords(root).at(-1)?.event, "night_failed");

    const resumed = await runNight({ root, night: NIGHT, ports, now, crash: { env: {} } });
    assert.deepEqual(resumed, { night: NIGHT, status: "finished", resumedFrom: 3 });
    assert.deepEqual(
      calls.map((call) => call.step),
      ["sweep", "resurrect", "probe", "probe", "operate", "gate", "report"],
    );
    assert.deepEqual(calls[4].args, [NIGHT, `morning/matrix-${NIGHT}.json`]);
    const resume = readRecords(root).find((record) => record.event === "night_resumed");
    assert.equal(resume?.message, "picked up again from step 3 of 6");
    assert.equal(resume?.fromStep, 3);
    assert.equal(resume?.of, 6);
  });

  it("logs the night's mode on its first line and every resume, and reads the text log's clock in the crew's zone", async () => {
    const calls: Call[] = [];
    let probes = 0;
    const ports = recordingPorts(calls, {
      probe: async (night) => {
        probes += 1;
        if (probes === 1) {
          throw new Error("the services did not start");
        }
        return { summary: "ran 3 crash cells", matrix: `morning/matrix-${night}.json` };
      },
    });
    const options = { root, night: NIGHT, ports, now, crash: { env: {} }, mode: "keyless" as const, timeZone: "Asia/Kolkata" };
    assert.equal((await runNight(options)).status, "failed");
    assert.equal((await runNight(options)).status, "finished");

    const records = readRecords(root);
    assert.equal(records[0].event, "night_started");
    assert.equal(records[0].mode, "keyless");
    assert.equal(records[0].message, "the night shift begins, keyless: 6 steps");
    assert.equal(records[0].at, "2026-12-19T02:00:00.000Z", "the JSON keeps ISO UTC");
    assert.equal(records.find((record) => record.event === "night_resumed")?.mode, "keyless");
    assert.equal(readTextLines(root)[0], "07:30:00  night-shift  the night shift begins, keyless: 6 steps");
    assert.equal((await gatherFacts(NIGHT, factDirs(root))).mode, "keyless");
  });

  it("records a skipped step as skipped, with its reason, and goes on", async () => {
    const calls: Call[] = [];
    const ports = recordingPorts(calls, {
      operate: async () => ({ summary: "skipped: no operable job has a red cell", status: "skipped", reason: "no operable job has a red cell" }),
      gate: async (_night, operation) => ({ summary: `skipped: ${String(operation.reason)}`, status: "skipped", reason: "the Surgeon did not operate" }),
    });
    const result = await runNight({ root, night: NIGHT, ports, now, crash: { env: {} } });
    assert.equal(result.status, "finished");
    const skipped = readRecords(root).filter((record) => record.event.endsWith("_skipped"));
    assert.deepEqual(
      skipped.map((record) => [record.role, record.event, record.reason]),
      [
        ["surgeon", "operate_skipped", "no operable job has a red cell"],
        ["gatekeeper", "gate_skipped", "the Surgeon did not operate"],
      ],
    );
    assert.ok(calls.some((call) => call.step === "report"));
  });

  it("refuses a crash point that is not one before running anything", async () => {
    const calls: Call[] = [];
    await assert.rejects(
      runNight({ root, night: NIGHT, ports: recordingPorts(calls), crash: { env: { [NIGHT_CRASH_ENV]: "after-lunch" } } }),
      RangeError,
    );
    assert.equal(calls.length, 0);
  });

  it("holds inside the step AFTERLIFE_NIGHT_HOLD_IN names: its started line is written, then the marker, before any of its work", async () => {
    const calls: Call[] = [];
    const seen: { written: string; calls: string[]; lastEvent: string | undefined }[] = [];
    let holds = 0;
    const crash = {
      env: { [NIGHT_HOLD_ENV]: "report" },
      pid: 42,
      write: (text: string) => {
        seen.push({ written: text, calls: calls.map((call) => call.step), lastEvent: readRecords(root).at(-1)?.event });
      },
      hold: async () => {
        holds += 1;
      },
    };
    const result = await runNight({ root, night: NIGHT, ports: recordingPorts(calls), now, crash });
    assert.equal(result.status, "finished", "a hold that lets go lets the step run");
    assert.deepEqual(seen, [
      {
        written: '{"nightHold":"report","pid":42}\n',
        calls: ["sweep", "resurrect", "probe", "operate", "gate"],
        lastEvent: "report_started",
      },
    ]);
    assert.equal(holds, 1);
    assert.deepEqual(
      calls.map((call) => call.step),
      [...NIGHT_STEPS],
    );
  });

  it("holds nowhere without AFTERLIFE_NIGHT_HOLD_IN, and refuses a step the night does not have before running anything", async () => {
    const written: string[] = [];
    const calls: Call[] = [];
    const hooks = { env: {}, write: (text: string) => written.push(text), hold: async () => {} };
    assert.equal((await runNight({ root, night: NIGHT, ports: recordingPorts(calls), now, crash: hooks })).status, "finished");
    assert.equal(written.length, 0);
    assert.equal(calls.length, NIGHT_STEPS.length);

    const refused: Call[] = [];
    await assert.rejects(
      runNight({ root: join(root, "other"), night: NIGHT, ports: recordingPorts(refused), crash: { env: { [NIGHT_HOLD_ENV]: "lunch" } } }),
      /AFTERLIFE_NIGHT_HOLD_IN must be one of sweep, resurrect, probe, operate, gate, report, got lunch/,
    );
    assert.equal(refused.length, 0);
  });
});

describe("the hold inside a step", () => {
  it("reads the step to hold in, and refuses anything else", () => {
    assert.equal(readNightHoldStep({}), undefined);
    assert.equal(readNightHoldStep({ [NIGHT_HOLD_ENV]: " " }), undefined);
    assert.equal(readNightHoldStep({ [NIGHT_HOLD_ENV]: " sweep " }), "sweep");
    assert.throws(() => readNightHoldStep({ [NIGHT_HOLD_ENV]: "after-sweep" }), RangeError);
  });

  it("prints its marker and waits only in the step it names", async () => {
    const written: string[] = [];
    let holds = 0;
    const hooks = {
      env: { [NIGHT_HOLD_ENV]: "resurrect" },
      pid: 7,
      write: (text: string) => written.push(text),
      hold: async () => {
        holds += 1;
      },
    };
    await nightHold("sweep", hooks);
    assert.equal(written.length, 0);
    await nightHold("resurrect", hooks);
    assert.deepEqual(written, ['{"nightHold":"resurrect","pid":7}\n']);
    assert.equal(holds, 1);
    assert.equal(nightHoldLine("gate", 9), '{"nightHold":"gate","pid":9}\n');
    assert.deepEqual(parseNightHold(written[0].trim()), { nightHold: "resurrect", pid: 7 });
    assert.equal(parseNightHold('{"nightHold":"lunch","pid":1}'), undefined);
    assert.equal(parseNightHold('{"nightHold":"report"}'), undefined);
    assert.equal(parseNightHold('{"nightCrashpoint":"after-sweep","pid":1}'), undefined);
    assert.equal(parseNightHold("[1]"), undefined);
    assert.equal(parseNightHold("not json"), undefined);
    assert.equal(parseNightMarker('{"nightHold":"report","pid":1}'), undefined, "a hold is not a crash point between steps");
  });
});

// ---------------------------------------------------------------------------
// Killing a real night process between every pair of steps

/** A night whose steps record that they ran, run as its own process. */
const CHILD_SCRIPT = `
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { runNight } from ${JSON.stringify(NIGHT_MODULE)};

const [root, night] = process.argv.slice(2);
const ran = (step, detail) => appendFileSync(join(root, "ran.jsonl"), JSON.stringify({ step, detail }) + "\\n");
const ports = {
  sweep: async () => { ran("sweep"); return { summary: "swept the shop", manifest: "manifest-" + night + ".json" }; },
  resurrect: async (_night, manifest) => { ran("resurrect", manifest); return { summary: "resurrected nobody" }; },
  probe: async () => { ran("probe"); return { summary: "ran the matrix", matrix: "matrix-" + night + ".json" }; },
  operate: async (_night, matrix) => { ran("operate", matrix); return { summary: "opened pull request #7", status: "operated", prNumber: 7 }; },
  gate: async (_night, operation) => { ran("gate", operation); return { summary: "merged pull request #7", status: "merged" }; },
  report: async () => { ran("report"); return { summary: "wrote the Morning Report" }; },
};
const result = await runNight({ root, night, ports });
process.stdout.write(JSON.stringify({ result }) + "\\n");
`;

type ChildRun = { killedAt?: string; lines: string[]; code: number | null };

/** Where to kill the child: at a crash point between steps, or held inside a step. */
type ChildKill = { crashAt?: string; holdIn?: string };

/** The marker on `line` that says the child is where `kill` wants it: `after-<step>`, or `in-<step>` for a hold. */
function killPointOf(line: string, kill: ChildKill): string | undefined {
  const crash = parseNightMarker(line);
  if (crash !== undefined && crash.nightCrashpoint === kill.crashAt) {
    return crash.nightCrashpoint;
  }
  const hold = parseNightHold(line);
  return hold !== undefined && hold.nightHold === kill.holdIn ? `in-${hold.nightHold}` : undefined;
}

/** Run the night in a child; with a crash point or a hold, SIGKILL it as soon as it prints that marker. */
function runChild(script: string, root: string, kill: ChildKill = {}): Promise<ChildRun> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env[NIGHT_CRASH_ENV];
  delete env[NIGHT_HOLD_ENV];
  if (kill.crashAt !== undefined) {
    env[NIGHT_CRASH_ENV] = kill.crashAt;
  }
  if (kill.holdIn !== undefined) {
    env[NIGHT_HOLD_ENV] = kill.holdIn;
  }
  const target = kill.crashAt ?? (kill.holdIn === undefined ? undefined : `in-${kill.holdIn}`);
  const child = spawn(process.execPath, [script, root, NIGHT], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const lines: string[] = [];
  let stderr = "";
  let killedAt: string | undefined;
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  createInterface({ input: child.stdout }).on("line", (line) => {
    lines.push(line);
    const point = killPointOf(line, kill);
    if (point !== undefined) {
      killedAt = point;
      child.kill("SIGKILL");
    }
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`the night did not ${target === undefined ? "finish" : `reach ${target}`} in time: ${stderr}`));
    }, 120_000);
    child.once("error", reject);
    child.once("close", (code) => {
      clearTimeout(timer);
      if (target !== undefined && killedAt === undefined) {
        reject(new Error(`the night exited with ${code} before ${target}: ${stderr}`));
        return;
      }
      resolve({ killedAt, lines, code });
    });
  });
}

describe("a night killed with SIGKILL between every pair of steps", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-night-kill-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it("resumes each time, runs no finished step again, and logs every resume", async () => {
    const script = join(root, "night-child.mjs");
    writeFileSync(script, CHILD_SCRIPT);
    const state = join(root, "crew");

    for (const point of NIGHT_CRASH_POINTS) {
      const run = await runChild(script, state, { crashAt: point });
      assert.equal(run.killedAt, point);
    }
    const last = await runChild(script, state);
    assert.equal(last.code, 0);
    const result = last.lines
      .filter((line) => line.startsWith('{"result"'))
      .map((line) => JSON.parse(line) as { result: unknown })
      .at(0);
    assert.deepEqual(result?.result, { night: NIGHT, status: "finished", resumedFrom: 6 });

    const ran = readFileSync(join(state, "ran.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { step: string; detail?: unknown });
    assert.deepEqual(
      ran.map((entry) => entry.step),
      [...NIGHT_STEPS],
      "every step ran exactly once",
    );
    // Each step's output reached the next across the kills.
    assert.equal(ran[1].detail, `manifest-${NIGHT}.json`);
    assert.equal(ran[3].detail, `matrix-${NIGHT}.json`);
    assert.deepEqual(ran[4].detail, { summary: "opened pull request #7", status: "operated", prNumber: 7 });

    const records = readRecords(state);
    assert.equal(records.filter((record) => record.event === "night_started").length, 1);
    assert.deepEqual(
      records.filter((record) => record.event === "night_resumed").map((record) => record.message),
      [2, 3, 4, 5, 6].map((step) => `picked up again from step ${step} of 6`),
    );
    assert.equal(records.at(-1)?.event, "night_finished");
    const lines = readTextLines(state);
    assert.ok(lines.every((line) => TEXT_LINE.test(line)), lines.join("\n"));
    assert.equal(lines.filter((line) => line.endsWith("night-shift  picked up again from step 2 of 6")).length, 1);

    const again = await runChild(script, state);
    assert.ok(again.lines.some((line) => line.includes('"status":"already-finished"')));
    assert.equal(readFileSync(join(state, "ran.jsonl"), "utf8").split("\n").filter((line) => line !== "").length, NIGHT_STEPS.length);
  });

  it("held inside each step in turn and killed there, runs that step again and no step twice", async () => {
    const script = join(root, "night-child.mjs");
    writeFileSync(script, CHILD_SCRIPT);
    const state = join(root, "crew");
    const ranSteps = (): string[] =>
      existsSync(join(state, "ran.jsonl"))
        ? readFileSync(join(state, "ran.jsonl"), "utf8")
            .split("\n")
            .filter((line) => line !== "")
            .map((line) => (JSON.parse(line) as { step: string }).step)
        : [];

    for (const [index, step] of NIGHT_STEPS.entries()) {
      const run = await runChild(script, state, { holdIn: step });
      assert.equal(run.killedAt, `in-${step}`);
      assert.deepEqual(ranSteps(), NIGHT_STEPS.slice(0, index), `${step} was killed before it did any of its work`);
      assert.equal(readRecords(state).at(-1)?.event, `${step}_started`, `${step}'s started line is on disk`);
    }
    const last = await runChild(script, state);
    assert.equal(last.code, 0);
    assert.deepEqual(ranSteps(), [...NIGHT_STEPS], "every step ran exactly once");

    const records = readRecords(state);
    for (const step of NIGHT_STEPS) {
      const lines = (kind: string): number => records.filter((record) => record.event === `${step}_${kind}`).length;
      assert.deepEqual([lines("started"), lines("finished")], [2, 1], `${step} started twice and finished once`);
    }
    assert.deepEqual(
      records.filter((record) => record.event === "night_resumed").map((record) => record.message),
      [1, 2, 3, 4, 5, 6].map((step) => `picked up again from step ${step} of 6`),
    );
    assert.equal(records.at(-1)?.event, "night_finished");
  });
});
