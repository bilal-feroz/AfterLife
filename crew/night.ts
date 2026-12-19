// The night: one checkpointed Omega workflow,
//
//   input -> sweep -> resurrect -> probe -> operate -> gate -> report -> output
//
// one tool step per crew member, each step's output feeding the next through
// the workflow's templates: the manifest's path, the matrix's path, the
// Surgeon's operation. The steps themselves are ports (see crew/steps.ts for
// the real ones), so the workflow's mechanics can be tested on their own.
//
// The runner writes nothing to disk itself. An awaited onEvent handler writes
// every `workflow.checkpointed` event to `.afterlife/night/<night>/checkpoint.json`
// (temp file, then rename) and appends it to `checkpoints.jsonl`, so the
// checkpoint is on disk before the next step starts. A night killed at any
// moment resumes from its last checkpoint: no finished step runs again, and the
// step that was running runs again, which every step is made safe for by
// looking before it acts. That is at least once, made safe by idempotency keys
// and look-before-you-act checks, never more.
//
// A night that finished leaves `finished.json` and is never run again.
//
// Crash points between steps, for tests: with AFTERLIFE_NIGHT_CRASH_AT set to
// `after-<step>`, the night prints `{"nightCrashpoint":"after-<step>","pid":N}`
// once that step's checkpoint is on disk, and waits to be killed, in the style
// of chaos/crashpoints.ts.
//
// A hold inside a step, for the pull-the-plug drill: with AFTERLIFE_NIGHT_HOLD_IN
// set to a step's name, the night writes that step's `started` line, prints
// `{"nightHold":"<step>","pid":N}` and waits to be killed, before the step does
// any of its work. A step that is over in milliseconds can then still be killed
// inside. Only the drill sets it, and only on the crew's first run.

import { existsSync } from "node:fs";
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  echoModel,
  inputStep,
  outputStep,
  tool,
  toolStep,
  type AgentWorkflow,
  type AgentWorkflowCheckpoint,
  type AgentWorkflowRunOutput,
  type AgentWorkflowStreamEvent,
  type JsonObject,
  type ToolDefinition,
} from "@future-agi/omega-core";
import { holdUntilKilled, type CrashpointHooks } from "../chaos/crashpoints.ts";
import { errorMessage, isRecord } from "../services/kit/http.ts";
import type { Env } from "../services/kit/service.ts";
import { now as shopNow } from "../shop/clock.ts";
import { NIGHT_SHIFT_ROLE, NIGHT_STEPS, roleOf, type NightStepId } from "./agents.ts";
import type { NightMode } from "./clerk/facts.ts";
import { requireNight } from "./coroner/manifest.ts";
import { nightLog, RUNS_DIR, type NightLog } from "./log.ts";
import { CREW_STATE_DIR } from "./surgeon/git.ts";

export const NIGHT_WORKFLOW_ID = "afterlife-night";
export const INPUT_NODE = "input";
export const OUTPUT_NODE = "output";
/** How many steps a night has, as the log counts them. */
export const STEP_COUNT = NIGHT_STEPS.length;

/** The variable naming the crash point between steps. */
export const NIGHT_CRASH_ENV = "AFTERLIFE_NIGHT_CRASH_AT";

/** The crash points between steps: after every step but the last. */
export const NIGHT_CRASH_POINTS: readonly string[] = NIGHT_STEPS.slice(0, -1).map((step) => `after-${step}`);

/** The variable naming the step the night holds in, right after the step's `started` line. */
export const NIGHT_HOLD_ENV = "AFTERLIFE_NIGHT_HOLD_IN";

/** What every step returns: one line for the log, and the data the next steps read. */
export type StepOutput = JsonObject & { summary: string };

/** The six steps. The real ones are in crew/steps.ts. */
export type NightPorts = {
  sweep(night: string): Promise<StepOutput>;
  resurrect(night: string, manifest: string): Promise<StepOutput>;
  probe(night: string): Promise<StepOutput>;
  operate(night: string, matrix: string): Promise<StepOutput>;
  gate(night: string, operation: JsonObject): Promise<StepOutput>;
  report(night: string): Promise<StepOutput>;
};

type StepSpec = {
  id: NightStepId;
  description: string;
  /** The tool step's arguments: templates into the run's input and the earlier steps' outputs. */
  arguments: JsonObject;
  inputSchema: JsonObject;
  call(ports: NightPorts, input: JsonObject): Promise<StepOutput>;
};

const NIGHT_ARGUMENT = "{{input.night}}";
const STRING: JsonObject = { type: "string" };
const OBJECT: JsonObject = { type: "object" };

function argumentsSchema(fields: Record<string, JsonObject>): JsonObject {
  return { type: "object", properties: fields, required: Object.keys(fields) };
}

function textArgument(input: JsonObject, name: string): string {
  const value = input[name];
  if (typeof value !== "string" || value === "") {
    throw new TypeError(`the step needs ${name} as a non-empty string, got ${JSON.stringify(value) ?? "nothing"}`);
  }
  return value;
}

function objectArgument(input: JsonObject, name: string): JsonObject {
  const value = input[name];
  if (!isRecord(value)) {
    throw new TypeError(`the step needs ${name} as an object, got ${JSON.stringify(value) ?? "nothing"}`);
  }
  return value as JsonObject;
}

/** The six tool steps, in order: what each takes from the run and which port it calls. */
export const STEP_SPECS: readonly StepSpec[] = [
  {
    id: "sweep",
    description: "The Coroner sweeps the shop for stuck orders and writes the Recovery Manifest.",
    arguments: { night: NIGHT_ARGUMENT },
    inputSchema: argumentsSchema({ night: STRING }),
    call: (ports, input) => ports.sweep(textArgument(input, "night")),
  },
  {
    id: "resurrect",
    description: "The Resurrector queues every manifest entry and drains the queue.",
    arguments: { night: NIGHT_ARGUMENT, manifest: "{{nodes.sweep.content.manifest}}" },
    inputSchema: argumentsSchema({ night: STRING, manifest: STRING }),
    call: (ports, input) => ports.resurrect(textArgument(input, "night"), textArgument(input, "manifest")),
  },
  {
    id: "probe",
    description: "The Chaos Lab kills every job at every crash point and writes the crash matrix.",
    arguments: { night: NIGHT_ARGUMENT },
    inputSchema: argumentsSchema({ night: STRING }),
    call: (ports, input) => ports.probe(textArgument(input, "night")),
  },
  {
    id: "operate",
    description: "The Surgeon hands the worst operable red job to Tirion and opens a pull request.",
    arguments: { night: NIGHT_ARGUMENT, matrix: "{{nodes.probe.content.matrix}}" },
    inputSchema: argumentsSchema({ night: STRING, matrix: STRING }),
    call: (ports, input) => ports.operate(textArgument(input, "night"), textArgument(input, "matrix")),
  },
  {
    id: "gate",
    description: "The Gatekeeper judges the Surgeon's pull request with SonarQube and the crash matrix.",
    arguments: { night: NIGHT_ARGUMENT, operation: "{{nodes.operate.content}}" },
    inputSchema: argumentsSchema({ night: STRING, operation: OBJECT }),
    call: (ports, input) => ports.gate(textArgument(input, "night"), objectArgument(input, "operation")),
  },
  {
    id: "report",
    description: "The Night Clerk writes the Morning Report.",
    arguments: { night: NIGHT_ARGUMENT },
    inputSchema: argumentsSchema({ night: STRING }),
    call: (ports, input) => ports.report(textArgument(input, "night")),
  },
];

// ---------------------------------------------------------------------------
// The workflow and its tools

/** The night's workflow: the input, the six tool steps, the output (the report step's result). */
export function nightWorkflow(): AgentWorkflow {
  return defineWorkflow({
    id: NIGHT_WORKFLOW_ID,
    name: "The night shift",
    steps: [
      inputStep(INPUT_NODE),
      ...STEP_SPECS.map((spec) => toolStep(spec.id, spec.id, { arguments: spec.arguments, description: spec.description })),
      outputStep(OUTPUT_NODE, { inputFrom: "nodes.report.content" }),
    ],
  }).workflow;
}

/**
 * A step's output as its log line's details: every field but the summary,
 * which is the line's text. The Night Clerk reads some of them, such as the
 * Surgeon's `triage` and `costLabel`.
 */
export function loggedDetails(output: StepOutput): Record<string, unknown> {
  return Object.fromEntries(Object.entries(output).filter(([key]) => key !== "summary"));
}

/** `skipped` for a step that chose to do nothing, else `finished`. */
export function endingOf(output: StepOutput): "skipped" | "finished" {
  return output.status === "skipped" ? "skipped" : "finished";
}

/**
 * Run one step, logging its start, its end, or its failure (which it rethrows,
 * so the night stops there). With AFTERLIFE_NIGHT_HOLD_IN naming the step, it
 * holds right after the start line, before the step does any work (nightHold).
 */
export async function runStep(
  spec: StepSpec,
  ports: NightPorts,
  input: JsonObject,
  log: NightLog,
  crash: CrashpointHooks = {},
): Promise<StepOutput> {
  const role = roleOf(spec.id);
  const number = NIGHT_STEPS.indexOf(spec.id) + 1;
  const where = { step: number, of: STEP_COUNT, stepId: spec.id };
  log(role, `${spec.id}_started`, `step ${number} of ${STEP_COUNT}, ${spec.id}: started`, where);
  try {
    await nightHold(spec.id, crash);
    const output = await spec.call(ports, input);
    log(role, `${spec.id}_${endingOf(output)}`, output.summary, { ...loggedDetails(output), ...where });
    return output;
  } catch (error) {
    const message = errorMessage(error);
    log(role, `${spec.id}_failed`, `step ${number} of ${STEP_COUNT}, ${spec.id}: failed: ${message}`, { ...where, error: message });
    throw error;
  }
}

/** One tool per step, named after it, calling its port; `crash` is where a hold inside a step reads its plan. */
export function nightTools(ports: NightPorts, log: NightLog, crash: CrashpointHooks = {}): ToolDefinition[] {
  return STEP_SPECS.map((spec) =>
    tool({
      name: spec.id,
      description: spec.description,
      inputSchema: spec.inputSchema,
      execute: async (input: JsonObject): Promise<JsonObject> => runStep(spec, ports, input, log, crash),
    }),
  );
}

// ---------------------------------------------------------------------------
// Checkpoints on disk

export type NightPaths = {
  dir: string;
  /** The last checkpoint, which a resume continues from. */
  checkpoint: string;
  /** Every checkpoint, one per line, in the order they were written. */
  history: string;
  /** Written once the night has finished, so it is never run again. */
  finished: string;
};

/** The crew's own state for one night: `.afterlife/night/<night>/` under `root`. */
export function nightStateDir(root: string, night: string): string {
  return join(root, CREW_STATE_DIR, "night", requireNight(night));
}

export function nightPaths(root: string, night: string): NightPaths {
  const dir = nightStateDir(root, night);
  return {
    dir,
    checkpoint: join(dir, "checkpoint.json"),
    history: join(dir, "checkpoints.jsonl"),
    finished: join(dir, "finished.json"),
  };
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value)}\n`);
  await rename(temp, path);
}

/** Write the checkpoint (temp file, then rename), then append it to the history. */
export async function saveCheckpoint(paths: NightPaths, checkpoint: AgentWorkflowCheckpoint): Promise<void> {
  await mkdir(paths.dir, { recursive: true });
  await writeJsonAtomic(paths.checkpoint, checkpoint);
  await appendFile(paths.history, `${JSON.stringify(checkpoint)}\n`);
}

function isMissingFile(error: unknown): boolean {
  return isRecord(error) && error.code === "ENOENT";
}

/** The checkpoint saved at `path`, or undefined when there is none. */
export async function readCheckpoint(path: string): Promise<AgentWorkflowCheckpoint | undefined> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as AgentWorkflowCheckpoint;
  } catch (error) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

/** The night step a checkpoint comes right after: the one before its next node. */
export function stepBefore(checkpoint: Pick<AgentWorkflowCheckpoint, "nextNodeIds">): NightStepId | undefined {
  const next = checkpoint.nextNodeIds[0];
  if (next === OUTPUT_NODE) {
    return NIGHT_STEPS[NIGHT_STEPS.length - 1];
  }
  const index = NIGHT_STEPS.indexOf(next as NightStepId);
  return index > 0 ? NIGHT_STEPS[index - 1] : undefined;
}

/** Where a resume picks up: the step it runs first (1 to 6), or null when only the output is left. */
export type ResumePoint = { step: number; stepId: NightStepId | null };

/** The first step a resume from `checkpoint` runs: the failed step of a failed run, else the next one. */
export function resumePoint(
  checkpoint: Pick<AgentWorkflowCheckpoint, "phase" | "nextNodeIds" | "scheduledNodeIds" | "completedNodeIds">,
): ResumePoint {
  const completed = new Set(checkpoint.completedNodeIds);
  const frontier =
    checkpoint.phase === "failed"
      ? checkpoint.scheduledNodeIds.filter((id) => !completed.has(id))
      : checkpoint.nextNodeIds;
  const next = NIGHT_STEPS.find((step) => frontier.includes(step));
  if (next !== undefined) {
    return { step: NIGHT_STEPS.indexOf(next) + 1, stepId: next };
  }
  return frontier.includes(OUTPUT_NODE) ? { step: STEP_COUNT, stepId: null } : { step: 1, stepId: NIGHT_STEPS[0] };
}

/** The resume line: `picked up again from step N of 6`. */
export function resumeMessage(point: ResumePoint): string {
  return point.stepId === null
    ? `picked up again after step ${point.step} of ${STEP_COUNT}`
    : `picked up again from step ${point.step} of ${STEP_COUNT}`;
}

// ---------------------------------------------------------------------------
// Crash points between steps

export type NightCrashMarker = { nightCrashpoint: string; pid: number };

/** The crash point AFTERLIFE_NIGHT_CRASH_AT names, or undefined when it is unset or blank. Anything else is refused. */
export function readNightCrashPoint(env: Env): string | undefined {
  const raw = env[NIGHT_CRASH_ENV]?.trim();
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (!NIGHT_CRASH_POINTS.includes(raw)) {
    throw new RangeError(`${NIGHT_CRASH_ENV} must be one of ${NIGHT_CRASH_POINTS.join(", ")}, got ${raw}`);
  }
  return raw;
}

/** The marker line for `point`: one JSON object, newline-terminated. */
export function nightMarkerLine(point: string, pid: number): string {
  return `${JSON.stringify({ nightCrashpoint: point, pid })}\n`;
}

/** The marker on `line`, or undefined when the line is anything else, such as a log line. */
export function parseNightMarker(line: string): NightCrashMarker | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { nightCrashpoint: point, pid } = value;
  return typeof point === "string" && NIGHT_CRASH_POINTS.includes(point) && typeof pid === "number"
    ? { nightCrashpoint: point, pid }
    : undefined;
}

function writeStdout(text: string): void {
  process.stdout.write(text);
}

/** A no-op unless AFTERLIFE_NIGHT_CRASH_AT names `point`. Then it prints the marker line and waits to be killed. */
export async function nightCrashpoint(point: string, hooks: CrashpointHooks = {}): Promise<void> {
  if (readNightCrashPoint(hooks.env ?? process.env) !== point) {
    return;
  }
  (hooks.write ?? writeStdout)(nightMarkerLine(point, hooks.pid ?? process.pid));
  await (hooks.hold ?? holdUntilKilled)();
}

// ---------------------------------------------------------------------------
// A hold inside a step

export type NightHoldMarker = { nightHold: NightStepId; pid: number };

function isNightStepName(value: unknown): value is NightStepId {
  return typeof value === "string" && (NIGHT_STEPS as readonly string[]).includes(value);
}

/** The step AFTERLIFE_NIGHT_HOLD_IN names, or undefined when it is unset or blank. Anything else is refused. */
export function readNightHoldStep(env: Env): NightStepId | undefined {
  const raw = env[NIGHT_HOLD_ENV]?.trim();
  if (raw === undefined || raw === "") {
    return undefined;
  }
  if (!isNightStepName(raw)) {
    throw new RangeError(`${NIGHT_HOLD_ENV} must be one of ${NIGHT_STEPS.join(", ")}, got ${raw}`);
  }
  return raw;
}

/** The hold's marker line for `step`: one JSON object, newline-terminated. */
export function nightHoldLine(step: NightStepId, pid: number): string {
  return `${JSON.stringify({ nightHold: step, pid })}\n`;
}

/** The hold's marker on `line`, or undefined when the line is anything else, such as a log line. */
export function parseNightHold(line: string): NightHoldMarker | undefined {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const { nightHold: step, pid } = value;
  return isNightStepName(step) && typeof pid === "number" ? { nightHold: step, pid } : undefined;
}

/**
 * A no-op unless AFTERLIFE_NIGHT_HOLD_IN names `step`. Then it prints the
 * hold's marker line and waits to be killed; the step has done none of its work.
 */
export async function nightHold(step: NightStepId, hooks: CrashpointHooks = {}): Promise<void> {
  if (readNightHoldStep(hooks.env ?? process.env) !== step) {
    return;
  }
  (hooks.write ?? writeStdout)(nightHoldLine(step, hooks.pid ?? process.pid));
  await (hooks.hold ?? holdUntilKilled)();
}

/** The onEvent handler: save every checkpoint before the runner goes on, then pass the crash point after its step. */
export function checkpointSaver(
  paths: NightPaths,
  crash: CrashpointHooks = {},
): (event: AgentWorkflowStreamEvent) => Promise<void> {
  return async (event) => {
    if (event.kind !== "workflow.checkpointed" || event.checkpoint === undefined) {
      return;
    }
    await saveCheckpoint(paths, event.checkpoint);
    const finished = event.checkpoint.phase === "after_superstep" ? stepBefore(event.checkpoint) : undefined;
    if (finished !== undefined) {
      await nightCrashpoint(`after-${finished}`, crash);
    }
  };
}

// ---------------------------------------------------------------------------
// Running a night

export type RunNightOptions = {
  /** The crew's root: the night's state goes under `.afterlife/night/`, the log under `runs/`. */
  root: string;
  night: string;
  ports: NightPorts;
  /** Where the log goes. Default `<root>/runs`. */
  runsDir?: string;
  /** The crash point's source and pause behaviour. Default: the process's. */
  crash?: CrashpointHooks;
  /** ISO time of log lines and the finished record. Default: the shop's clock. */
  now?: () => string;
  /** How the night runs, logged on its first line (and on every resume) for the Night Clerk. */
  mode?: NightMode;
  /** The IANA zone the text log's clock is read in (AFTERLIFE_TZ). Default UTC. */
  timeZone?: string;
};

export type NightStatus = "finished" | "already-finished" | "failed";

export type NightResult = {
  night: string;
  status: NightStatus;
  /** The step a resume picked up from, when this run was one. */
  resumedFrom?: number;
  /** Why the night stopped, when it failed. */
  error?: string;
};

function createRunner(ports: NightPorts, log: NightLog, paths: NightPaths, crash: CrashpointHooks): AgentWorkflowRunner {
  const tools = new ToolRegistry();
  for (const definition of nightTools(ports, log, crash)) {
    tools.register(definition);
  }
  const runtime = new OmegaRuntime({
    tools,
    providers: new ProviderRegistry().register(echoModel()),
    autoTracing: false,
  });
  // No tool journal: a journal would refuse to run again the step a killed
  // night had started. Each step is safe to repeat instead (see crew/steps.ts).
  return new AgentWorkflowRunner({ runtime, agents: [], journal: false, onEvent: checkpointSaver(paths, crash) });
}

/** Why a run that did not succeed stopped: its first failed step's error. */
export function runFailure(output: Pick<AgentWorkflowRunOutput, "status" | "steps">): string {
  const failed = output.steps.find((step) => step.status === "failed");
  return failed === undefined ? `the workflow ended ${output.status}` : `${failed.nodeId}: ${failed.error ?? "failed"}`;
}

/** Whether the night at `paths` has finished: its record, or a checkpoint of a finished run. */
export async function isFinished(paths: NightPaths, checkpoint: AgentWorkflowCheckpoint | undefined): Promise<boolean> {
  return existsSync(paths.finished) || checkpoint?.phase === "finished";
}

async function markFinished(paths: NightPaths, night: string, at: string): Promise<void> {
  await mkdir(paths.dir, { recursive: true });
  await writeJsonAtomic(paths.finished, { night, finishedAt: at });
}

/** The first line's text: `the night shift begins: 6 steps`, and the mode when it is known. */
export function startMessage(mode: NightMode | undefined): string {
  return mode === undefined ? `the night shift begins: ${STEP_COUNT} steps` : `the night shift begins, ${mode}: ${STEP_COUNT} steps`;
}

async function startOrResume(
  runner: AgentWorkflowRunner,
  night: string,
  checkpoint: AgentWorkflowCheckpoint | undefined,
  log: NightLog,
  mode: NightMode | undefined,
): Promise<{ output: AgentWorkflowRunOutput; resumedFrom?: number }> {
  const workflow = nightWorkflow();
  if (checkpoint === undefined) {
    log(NIGHT_SHIFT_ROLE, "night_started", startMessage(mode), { steps: STEP_COUNT, mode });
    return { output: await runner.run(workflow, { input: { night } }) };
  }
  const point = resumePoint(checkpoint);
  log(NIGHT_SHIFT_ROLE, "night_resumed", resumeMessage(point), {
    fromStep: point.step,
    of: STEP_COUNT,
    stepId: point.stepId,
    checkpoint: checkpoint.id,
    phase: checkpoint.phase,
    mode,
  });
  const input = checkpoint.state.input ?? { night };
  return { output: await runner.resume(workflow, { input }, { checkpoint }), resumedFrom: point.step };
}

/**
 * Run the night, or resume it from its last checkpoint. A night that already
 * finished is not run again. Never throws for a failed step: the failure is
 * logged and returned, and the next run picks the night up again there.
 */
export async function runNight(options: RunNightOptions): Promise<NightResult> {
  const night = requireNight(options.night);
  const now = options.now ?? shopNow;
  const crash = options.crash ?? {};
  // Read before anything runs, so a typo stops the night at once.
  readNightCrashPoint(crash.env ?? process.env);
  readNightHoldStep(crash.env ?? process.env);
  const paths = nightPaths(options.root, night);
  const log = nightLog({ night, dir: options.runsDir ?? join(options.root, RUNS_DIR), now, timeZone: options.timeZone });
  const checkpoint = await readCheckpoint(paths.checkpoint);
  if (await isFinished(paths, checkpoint)) {
    if (!existsSync(paths.finished)) {
      // The run finished, and the process died before it recorded that.
      await markFinished(paths, night, now());
    }
    log(NIGHT_SHIFT_ROLE, "night_already_finished", `the night of ${night} already finished; it is not run again`, {
      mode: options.mode,
    });
    return { night, status: "already-finished" };
  }
  const runner = createRunner(options.ports, log, paths, crash);
  let output: AgentWorkflowRunOutput;
  let resumedFrom: number | undefined;
  try {
    ({ output, resumedFrom } = await startOrResume(runner, night, checkpoint, log, options.mode));
  } catch (error) {
    const message = errorMessage(error);
    log(NIGHT_SHIFT_ROLE, "night_failed", `the night stopped: ${message}; the next run picks it up again`, { error: message });
    return { night, status: "failed", error: message };
  }
  const resumed = resumedFrom === undefined ? {} : { resumedFrom };
  if (output.status === "succeeded") {
    await markFinished(paths, night, now());
    log(NIGHT_SHIFT_ROLE, "night_finished", `the night shift is done: all ${STEP_COUNT} steps finished`, resumed);
    return { night, status: "finished", ...resumed };
  }
  const error = runFailure(output);
  log(NIGHT_SHIFT_ROLE, "night_failed", `the night stopped at ${error}; the next run picks it up again`, { error, ...resumed });
  return { night, status: "failed", error, ...resumed };
}
