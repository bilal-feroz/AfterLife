// Tirion as an Omega CLI subagent: the shell profile the Surgeon runs it with,
// and the parser for the result JSON it prints with `--format result-json`.
//
// The session id is derived from the night and the job, and every run passes
// `--resume-existing`, so a crew that died mid-surgery reopens the same Tirion
// conversation instead of starting over.

import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createShellSubagentProfile, type SubagentProfile } from "@future-agi/omega-core";
import { isObject, nonEmpty, type Env } from "./support.ts";

export const DEFAULT_TIRION_BIN = "tirion";
export const DEFAULT_TIMEOUT_SECONDS = 3600;
/** Tirion's exit code for "provider connection lost, safe to retry". */
export const EXIT_PROVIDER_CONNECTION_LOST = 75;
/** Time the supervisor allows past Tirion's own `--timeout`, so Tirion stops first and still prints its result. */
export const SUPERVISOR_GRACE_SECONDS = 120;

const ENV_NAME = /^[A-Za-z_]\w*$/;
const DENY_TOOL = "--deny-tool";
const EXTRA_ARGS_SHAPE = 'a JSON array of non-empty strings, such as ["--deny-tool","shell"]';

/** One Tirion run: the task file, the worktree it works in and its session. */
export type TirionRun = {
  taskFile: string;
  worktree: string;
  sessionName: string;
  timeoutSeconds: number;
};

export type TirionCommand = { command: string; prefixArgs: string[] };

export type TirionOutcome = { status: string; reason?: string };

/** What the Surgeon reads from Tirion's result JSON. */
export type TirionResult = {
  sessionId: string | undefined;
  finalText: string;
  outcome: TirionOutcome;
  costUsd: number;
};

/** The Tirion session name for one job on one night. */
export function surgeonSessionName(night: string, jobId: string): string {
  return `surgeon-${night}-${jobId}`;
}

export function tirionArgs(run: TirionRun): string[] {
  return [
    "--prompt",
    `@${run.taskFile}`,
    "--format",
    "result-json",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "fail-on-ask",
    "--timeout",
    String(run.timeoutSeconds),
    "--cd",
    run.worktree,
    "--session-id",
    run.sessionName,
    "--resume-existing",
  ];
}

/** The variable names listed in `TIRION_PASS_ENV` (comma separated), without blanks, invalid names or repeats. */
export function passEnvNames(env: Env): string[] {
  const listed = (env.TIRION_PASS_ENV ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => ENV_NAME.test(name));
  return [...new Set(listed)];
}

/**
 * Tirion's whole environment: `TIRION_HOME` (default `~/.tirion`) and the
 * provider variables named in `TIRION_PASS_ENV`. The sandbox passes nothing
 * else from the host, so these are listed explicitly.
 */
export function tirionEnv(env: Env, home: string = homedir()): Record<string, string> {
  const passed: Record<string, string> = {};
  for (const name of passEnvNames(env)) {
    const value = env[name];
    if (value !== undefined) {
      passed[name] = value;
    }
  }
  passed.TIRION_HOME = nonEmpty(env.TIRION_HOME) ?? join(home, ".tirion");
  return passed;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

/**
 * Extra Tirion arguments from `TIRION_EXTRA_ARGS`, appended after the Surgeon's
 * own: a JSON array of strings, such as `["--deny-tool","shell"]`. Unset or
 * blank means none. Any other value throws, so a typo never goes unnoticed.
 */
export function tirionExtraArgs(env: Env): string[] {
  const text = nonEmpty(env.TIRION_EXTRA_ARGS);
  if (text === undefined) {
    return [];
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new TypeError(`TIRION_EXTRA_ARGS must be ${EXTRA_ARGS_SHAPE}; it is not JSON: ${text}`);
  }
  if (!Array.isArray(value) || !value.every(isNonEmptyString)) {
    throw new TypeError(`TIRION_EXTRA_ARGS must be ${EXTRA_ARGS_SHAPE}; got ${text}`);
  }
  return value;
}

/** The tools one argument denies: the value after `--deny-tool`, or of `--deny-tool=<tools>`, comma separated. */
function deniedToolsAt(args: readonly string[], index: number): string[] {
  const arg = args[index];
  let value: string | undefined;
  if (arg === DENY_TOOL) {
    value = args[index + 1];
  } else if (arg.startsWith(`${DENY_TOOL}=`)) {
    value = arg.slice(DENY_TOOL.length + 1);
  }
  return value === undefined ? [] : value.split(",").map((tool) => tool.trim());
}

/** Whether these Tirion arguments turn its shell tool off, so it cannot run commands. */
export function deniesShellTool(args: readonly string[]): boolean {
  return args.some((_, index) => deniedToolsAt(args, index).includes("shell"));
}

/** `TIRION_BIN` (default `tirion`). A `.ts` file, such as the fake, runs through this Node. */
export function tirionCommand(env: Env): TirionCommand {
  const bin = nonEmpty(env.TIRION_BIN) ?? DEFAULT_TIRION_BIN;
  if (bin.endsWith(".ts")) {
    return { command: process.execPath, prefixArgs: [resolve(bin)] };
  }
  return { command: bin, prefixArgs: [] };
}

export function createTirionProfile(run: TirionRun, env: Env = process.env): SubagentProfile {
  const { command, prefixArgs } = tirionCommand(env);
  return createShellSubagentProfile({
    id: "tirion-surgeon",
    name: "Tirion",
    runtime: "code-agent",
    command,
    args: [...prefixArgs, ...tirionArgs(run), ...tirionExtraArgs(env)],
    env: tirionEnv(env),
    timeoutMs: (run.timeoutSeconds + SUPERVISOR_GRACE_SECONDS) * 1000,
    description: "Tirion, run headless in the job's worktree: the crew's only hands.",
    metadata: { sessionName: run.sessionName },
  });
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function lastJsonLine(text: string): Record<string, unknown> | undefined {
  const lines = text.split(/\r?\n/).reverse();
  for (const line of lines) {
    const json = parseJsonObject(line.trim());
    if (json !== undefined) {
      return json;
    }
  }
  return undefined;
}

function toOutcome(value: unknown): TirionOutcome {
  if (!isObject(value) || typeof value.status !== "string") {
    return { status: "unknown" };
  }
  return typeof value.reason === "string"
    ? { status: value.status, reason: value.reason }
    : { status: value.status };
}

function microsOf(part: unknown): number | undefined {
  return isObject(part) && typeof part.estimated_usd_micros === "number"
    ? part.estimated_usd_micros
    : undefined;
}

/** The session's estimated cost in dollars (`usage.session`, else `usage.turn`), 0 when absent. */
export function costUsdOf(usage: unknown): number {
  if (!isObject(usage)) {
    return 0;
  }
  return (microsOf(usage.session) ?? microsOf(usage.turn) ?? 0) / 1_000_000;
}

/** Read Tirion's result JSON from its standard output; `undefined` when there is none. */
export function parseTirionResult(stdout: string): TirionResult | undefined {
  const text = stdout.replace(/^\uFEFF/, "").trim();
  const json = parseJsonObject(text) ?? lastJsonLine(text);
  if (json === undefined) {
    return undefined;
  }
  return {
    sessionId: typeof json.session_id === "string" ? json.session_id : undefined,
    finalText: typeof json.final_text === "string" ? json.final_text : "",
    outcome: toOutcome(json.outcome),
    costUsd: costUsdOf(json.usage),
  };
}
