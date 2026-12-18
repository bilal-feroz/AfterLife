// A stand-in for the Tirion CLI, for tests and keyless demos. It takes the
// same flags the Surgeon passes (`--prompt @<file> --format result-json ...
// --session-id <name> --resume-existing`), applies a known patch from the
// fixtures folder to the `--cd` worktree and prints a result JSON shaped like
// Tirion's. It also takes `--deny-tool <tool>`, which TIRION_EXTRA_ARGS may add;
// it runs no tools, so there is nothing to deny.
//
// Settings (they reach it only through TIRION_PASS_ENV, like a provider key):
//   FAKE_TIRION_FAIL_TIMES   the first N runs of a session exit 75 ("provider connection lost")
//   FAKE_TIRION_PATCH        the patch file; default fixtures/<jobId>.patch.json
//   FAKE_TIRION_COST_MICROS  the cost it reports, in millionths of a dollar (0 included);
//                            unset, it reports DEFAULT_COST_MICROS

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isMainModule, isObject, nonEmpty, writeFileAtomic, type Env } from "./support.ts";

export const FIXTURES_DIR = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
export const DEFAULT_COST_MICROS = 1_234_567;

const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--prompt",
  "--format",
  "--access",
  "--prompt-permission-mode",
  "--timeout",
  "--cd",
  "--session-id",
  "--deny-tool",
]);

export type FakeFlags = {
  taskFile: string;
  worktree: string;
  sessionName: string;
  resumeExisting: boolean;
};

export type FakeRun = { exitCode: number; stdout: string; stderr: string };

export type FilePatch = { path: string; before: string; after: string };

class UsageError extends Error {}

function readFlagValues(argv: readonly string[]): { values: Map<string, string>; resume: boolean } {
  const values = new Map<string, string>();
  let resume = false;
  let index = 0;
  while (index < argv.length) {
    const flag = argv[index];
    if (flag === "--resume-existing") {
      resume = true;
      index += 1;
    } else if (VALUE_FLAGS.has(flag)) {
      const value = argv[index + 1];
      if (value === undefined) {
        throw new UsageError(`${flag} needs a value`);
      }
      values.set(flag, value);
      index += 2;
    } else {
      throw new UsageError(`unknown flag ${flag}`);
    }
  }
  return { values, resume };
}

function required(values: Map<string, string>, flag: string): string {
  const value = values.get(flag);
  if (value === undefined) {
    throw new UsageError(`${flag} is required`);
  }
  return value;
}

/** Parse the Surgeon's Tirion flags; throws on anything Tirion would refuse. */
export function parseFakeArgs(argv: readonly string[]): FakeFlags {
  const { values, resume } = readFlagValues(argv);
  const prompt = required(values, "--prompt");
  if (!prompt.startsWith("@")) {
    throw new UsageError("--prompt must name a task file as @<path>");
  }
  if (required(values, "--format") !== "result-json") {
    throw new UsageError("--format must be result-json");
  }
  return {
    taskFile: resolve(prompt.slice(1)),
    worktree: resolve(required(values, "--cd")),
    sessionName: required(values, "--session-id"),
    resumeExisting: resume,
  };
}

/** The job id in a Surgeon session name, `surgeon-<YYYY-MM-DD>-<jobId>`. */
export function jobIdOf(sessionName: string): string | undefined {
  return /^surgeon-\d{4}-\d{2}-\d{2}-(.+)$/.exec(sessionName)?.[1];
}

/** A stable Tirion-style session id for a session name. */
export function fakeSessionId(sessionName: string): string {
  return `sess_${createHash("sha256").update(sessionName).digest("hex").slice(0, 16)}`;
}

function normalize(text: string): string {
  return text.replaceAll("\r\n", "\n");
}

/** Read a patch file: each entry names a path in the worktree and its before and after fixtures. */
export function loadPatch(patchPath: string): FilePatch[] {
  const json: unknown = JSON.parse(readFileSync(patchPath, "utf8"));
  if (!isObject(json) || !Array.isArray(json.files)) {
    throw new TypeError(`${patchPath} has no files list`);
  }
  const base = dirname(patchPath);
  return json.files.map((entry: unknown) => {
    if (!isObject(entry) || typeof entry.path !== "string" || typeof entry.before !== "string" || typeof entry.after !== "string") {
      throw new TypeError(`${patchPath} has a malformed entry`);
    }
    return {
      path: entry.path,
      before: normalize(readFileSync(join(base, entry.before), "utf8")),
      after: normalize(readFileSync(join(base, entry.after), "utf8")),
    };
  });
}

/** Apply the patch to `worktree`. A file already patched is left alone; a file in any other state fails. */
export function applyPatch(worktree: string, files: readonly FilePatch[]): "applied" | "already-applied" {
  const current = files.map((file) => {
    const path = join(worktree, file.path);
    return existsSync(path) ? normalize(readFileSync(path, "utf8")) : undefined;
  });
  files.forEach((file, index) => {
    if (current[index] !== file.before && current[index] !== file.after) {
      throw new Error(`patch does not apply to ${file.path}`);
    }
  });
  if (files.every((file, index) => current[index] === file.after)) {
    return "already-applied";
  }
  for (const file of files) {
    writeFileSync(join(worktree, file.path), file.after);
  }
  return "applied";
}

/** FAKE_TIRION_COST_MICROS as a whole number of micro-dollars, 0 included; unset, blank or not a whole number gives DEFAULT_COST_MICROS. */
export function costMicrosFrom(env: Env): number {
  const text = nonEmpty(env.FAKE_TIRION_COST_MICROS);
  const value = text === undefined ? Number.NaN : Number(text);
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_COST_MICROS;
}

function countFrom(env: Env, name: string): number {
  const value = Number(nonEmpty(env[name]) ?? "0");
  return Number.isInteger(value) && value > 0 ? value : 0;
}

function resultJson(sessionName: string, exitCode: number, outcome: Record<string, string>, finalText: string, costMicros: number): string {
  const usage = { estimated_usd_micros: costMicros, input_tokens: 0, output_tokens: 0 };
  return `${JSON.stringify({
    schema_version: 1,
    session_id: fakeSessionId(sessionName),
    outcome,
    exit_code: exitCode,
    exit_classification: exitCode === 0 ? "success" : "incomplete",
    final_text: finalText,
    usage: { turn: usage, session: usage },
    provider: "fake",
  })}\n`;
}

function readAttempts(statePath: string): number | undefined {
  if (!existsSync(statePath)) {
    return undefined;
  }
  const json: unknown = JSON.parse(readFileSync(statePath, "utf8"));
  return isObject(json) && typeof json.attempts === "number" ? json.attempts : 0;
}

function patchPathFor(env: Env, sessionName: string): string {
  return nonEmpty(env.FAKE_TIRION_PATCH) ?? join(FIXTURES_DIR, `${jobIdOf(sessionName) ?? "unknown"}.patch.json`);
}

function operateOnWorktree(flags: FakeFlags, env: Env, costMicros: number): FakeRun {
  const patchPath = patchPathFor(env, flags.sessionName);
  try {
    const state = applyPatch(flags.worktree, loadPatch(patchPath));
    const text = state === "applied" ? `Applied the fix from ${patchPath}.` : "The fix was already in place.";
    return { exitCode: 0, stdout: resultJson(flags.sessionName, 0, { status: "completed" }, text, costMicros), stderr: "" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const outcome = { status: "failed", reason: "patch_failed" };
    return { exitCode: 1, stdout: resultJson(flags.sessionName, 1, outcome, message, costMicros), stderr: `${message}\n` };
  }
}

/** One run of the fake Tirion. Pure apart from the session file under TIRION_HOME and the patched worktree. */
export function runFakeTirion(argv: readonly string[], env: Env): FakeRun {
  let flags: FakeFlags;
  try {
    flags = parseFakeArgs(argv);
  } catch (error) {
    return { exitCode: 2, stdout: "", stderr: `${(error as Error).message}\n` };
  }
  const home = nonEmpty(env.TIRION_HOME);
  if (home === undefined) {
    return { exitCode: 2, stdout: "", stderr: "TIRION_HOME is not set\n" };
  }
  if (!existsSync(flags.taskFile)) {
    return { exitCode: 2, stdout: "", stderr: `no task file at ${flags.taskFile}\n` };
  }
  const statePath = join(home, "fake-tirion", `${flags.sessionName}.json`);
  const previous = readAttempts(statePath);
  if (previous !== undefined && !flags.resumeExisting) {
    return { exitCode: 1, stdout: "", stderr: `session ${flags.sessionName} exists; pass --resume-existing\n` };
  }
  const attempts = (previous ?? 0) + 1;
  writeFileAtomic(statePath, JSON.stringify({ attempts }));
  const costMicros = costMicrosFrom(env);
  if (attempts <= countFrom(env, "FAKE_TIRION_FAIL_TIMES")) {
    const outcome = { status: "incomplete", reason: "provider_connection_lost" };
    return {
      exitCode: 75,
      stdout: resultJson(flags.sessionName, 75, outcome, "The provider connection was lost.", costMicros),
      stderr: "provider connection lost\n",
    };
  }
  return operateOnWorktree(flags, env, costMicros);
}

/** How many times a session has been run, from its file under TIRION_HOME. */
export function fakeAttempts(tirionHome: string, sessionName: string): number {
  return readAttempts(join(tirionHome, "fake-tirion", `${sessionName}.json`)) ?? 0;
}

if (isMainModule(import.meta.url)) {
  const run = runFakeTirion(process.argv.slice(2), process.env);
  process.stdout.write(run.stdout);
  process.stderr.write(run.stderr);
  process.exitCode = run.exitCode;
}
