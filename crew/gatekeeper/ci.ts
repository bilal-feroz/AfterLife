// What CI says about a pull request's head commit. Nothing merges until every
// check on that commit has passed: GitHub Actions runs and commit statuses
// alike, SonarCloud's included.
//
// - `waitForChecks` looks, with backoff, until GitHub reports the head commit
//   and every check on it has finished, or until the time runs out. A check
//   still running at the timeout blocks the merge: "CI did not finish within
//   30 minutes".
// - A check that failed, was cancelled or timed out blocks the merge. For a
//   GitHub Actions run, the report keeps the failing test lines of its log
//   (`gh run view <run-id> --log-failed`), for the fix prompt.
// - `ghCi` reads GitHub through the GitHub CLI. `standInCi` is the keyless
//   night's CI: `npm run typecheck` and the operated job's own tests, run in the
//   worktree and reported as one check, `test (local stand-in)`. It does not run
//   the whole `npm test`: that holds the pull-the-plug drill, which runs a
//   keyless night, which would run the stand-in again.

import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleepFor } from "node:timers/promises";
import { execCommand, mustSucceed, type Exec, type ExecResult } from "../surgeon/exec.ts";
import { isObject, nonEmpty, positiveInteger, type Env } from "../surgeon/support.ts";
import { errorText, nextDelay, sameCommit, type WaitSettings } from "./wait.ts";

/** The check the keyless night's stand-in CI reports. */
export const STAND_IN_CHECK = "test (local stand-in)";
export const DEFAULT_CI_TIMEOUT_SECONDS = 1800;
export const DEFAULT_CI_POLL_SECONDS = 10;
export const DEFAULT_CI_MAX_POLL_SECONDS = 60;
/** The failing test lines kept of one check's log, at most. */
export const MAX_FAILURE_LINES = 40;
/** The lines kept under one failing test, at most. */
export const MAX_LINES_PER_FAILURE = 12;
/** The characters kept of one log line. */
export const MAX_LINE_CHARS = 300;
/** The longest a stand-in test file may run, as `npm test` allows. */
export const STAND_IN_TEST_TIMEOUT_MS = 300_000;
/** At most this many check names are listed in a summary; more are counted. */
const MAX_NAMES_IN_SUMMARY = 3;

/** One check on a commit, as `gh pr checks --json name,state,bucket,link` prints it. */
export type CiCheck = {
  name: string;
  /** `SUCCESS`, `FAILURE`, `IN_PROGRESS`, `CANCELLED`, `TIMED_OUT`...; a commit status says `SUCCESS`, `FAILURE`, `ERROR` or `PENDING`. */
  state: string;
  /** How `gh` sorts the state: `pass`, `fail`, `pending`, `skipping` or `cancel`; empty when unknown. */
  bucket: string;
  /** Where the check's details are; empty when it has none. */
  link: string;
};

/** How a check counts for the merge. */
export type CheckOutcome = "passed" | "skipped" | "pending" | "failed";

/** A check that keeps the pull request from merging. */
export type CiFinding = CiCheck & {
  outcome: "pending" | "failed";
  /** How many tests failed, as the check's log counts them; null when it does not say. */
  failingTests: number | null;
  /** The failing test lines of the check's log, at most MAX_FAILURE_LINES. */
  lines: string[];
  /** Why the log could not be read; empty when it was read, or when there was none to read. */
  logError: string;
};

/** `unfinished`: a check was still running when the time ran out, or none reported on the head commit. */
export type CiStatus = "passed" | "failed" | "unfinished";

export type CiReport = {
  status: CiStatus;
  /** The commit the checks are for. */
  headSha: string;
  /** Every check on that commit. */
  checks: CiCheck[];
  /** The checks that did not pass: failed, cancelled or timed out, or still running at the timeout. */
  blocking: CiFinding[];
  /** One line saying it, such as `CI failed (test: 1 failing test)`. */
  summary: string;
};

/** One look at GitHub: the pull request's head commit, and the checks on it. */
export type CiLook = { headSha: string | null; checks: CiCheck[] };

/** A look that could not be made says why. */
export type CiLookResult = CiLook & { error?: string };

/** What the Gatekeeper asks CI about. */
export type CiTarget = {
  pr: number;
  headSha: string;
  /** The worktree checked out at `headSha`. */
  worktree: string;
  /** The operated job's own test files, relative to the worktree. */
  testFiles: readonly string[];
};

export type GateCi = {
  look(target: CiTarget): Promise<CiLook>;
  /** The log of a check that failed; empty when there is none to read, such as for a commit status. */
  failedLog(check: CiCheck, target: CiTarget): Promise<string>;
};

export type CiWaitOptions = {
  ci: GateCi;
  settings: WaitSettings;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (event: string, detail?: Record<string, unknown>) => void;
};

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

function clip(line: string): string {
  return line.length <= MAX_LINE_CHARS ? line : `${line.slice(0, MAX_LINE_CHARS - 1).trimEnd()}…`;
}

/** `CI_WAIT_TIMEOUT_SECONDS` (default 1800), `CI_POLL_SECONDS` (first pause, default 10) and `CI_MAX_POLL_SECONDS` (default 60). */
export function ciWaitSettings(env: Env): WaitSettings {
  return {
    timeoutMs: positiveInteger(env, "CI_WAIT_TIMEOUT_SECONDS", DEFAULT_CI_TIMEOUT_SECONDS) * 1000,
    initialDelayMs: positiveInteger(env, "CI_POLL_SECONDS", DEFAULT_CI_POLL_SECONDS) * 1000,
    maxDelayMs: positiveInteger(env, "CI_MAX_POLL_SECONDS", DEFAULT_CI_MAX_POLL_SECONDS) * 1000,
  };
}

// ---------------------------------------------------------------------------
// How a check counts

const OUTCOME_OF_STATE: ReadonlyMap<string, CheckOutcome> = new Map<string, CheckOutcome>([
  ["SUCCESS", "passed"],
  ["SKIPPED", "skipped"],
  ["NEUTRAL", "skipped"],
  ["QUEUED", "pending"],
  ["IN_PROGRESS", "pending"],
  ["PENDING", "pending"],
  ["WAITING", "pending"],
  ["REQUESTED", "pending"],
  ["EXPECTED", "pending"],
  ["FAILURE", "failed"],
  ["ERROR", "failed"],
  ["CANCELLED", "failed"],
  ["TIMED_OUT", "failed"],
  ["ACTION_REQUIRED", "failed"],
  ["STARTUP_FAILURE", "failed"],
  ["STALE", "failed"],
]);

const OUTCOME_OF_BUCKET: ReadonlyMap<string, CheckOutcome> = new Map<string, CheckOutcome>([
  ["pass", "passed"],
  ["skipping", "skipped"],
  ["pending", "pending"],
  ["fail", "failed"],
  ["cancel", "failed"],
]);

/**
 * How a check counts: by its state, else by `gh`'s bucket. A check that names
 * neither blocks the merge. A skipped or neutral check does not block, as on
 * GitHub, but a commit whose checks were all skipped has not passed CI.
 */
export function checkOutcome(check: Pick<CiCheck, "state" | "bucket">): CheckOutcome {
  return OUTCOME_OF_STATE.get(check.state.trim().toUpperCase()) ?? OUTCOME_OF_BUCKET.get(check.bucket.trim().toLowerCase()) ?? "failed";
}

const STATE_WORDS: ReadonlyMap<string, string> = new Map([
  ["SUCCESS", "passed"],
  ["FAILURE", "failed"],
  ["ERROR", "error"],
]);

/** A check's state in words: `failed`, `cancelled`, `timed out`, `in progress`. */
export function stateWords(state: string): string {
  const key = state.trim().toUpperCase();
  if (key === "") {
    return "no result";
  }
  return STATE_WORDS.get(key) ?? key.toLowerCase().replaceAll("_", " ");
}

/** What a check that did not pass did: `1 failing test`, or its state in words. */
export function findingDetail(finding: Pick<CiFinding, "state" | "failingTests">): string {
  return finding.failingTests !== null && finding.failingTests > 0
    ? plural(finding.failingTests, "failing test", "failing tests")
    : stateWords(finding.state);
}

/** `30 minutes`, or `90 seconds` when it is not a whole number of minutes. */
export function waitedFor(ms: number): string {
  return ms % 60_000 === 0 ? plural(ms / 60_000, "minute", "minutes") : plural(Math.round(ms / 1000), "second", "seconds");
}

// ---------------------------------------------------------------------------
// The failing test lines of a log

const TIMESTAMP = /^\uFEFF?\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z ?/u;
const COLOUR = new RegExp(`${String.fromCodePoint(0x1b)}\\[[\\d;]*[A-Za-z]`, "gu");
/** The line that opens the spec reporter's list of failures, which repeats each one with where its test is. */
const FAILING_TESTS = /^\s*✖ failing tests:\s*$/u;
/** `ℹ fail 1` from the spec reporter, `# fail 1` from TAP. */
const FAIL_COUNT = /^\s*(?:ℹ|#)\s*fail\s+(\d+)\s*$/u;
/** A failing test, or where it is: `✖ name`, `not ok 3 - name`, `test at file:line:column`. */
const FAILURE = /^\s*(?:✖|not ok\b|test at )/u;
/** A line that is about the next test, the end of a TAP failure's details, or npm's and GitHub's own lines after the tests. */
const NEXT_TEST = /^\s*(?:✔|ℹ|▶|﹣|ok \d|# |stack:|\.\.\.$|npm (?:error|ERR!)|##\[)/u;
/** Lines under a failure that say nothing about why it failed: stack frames, error fields, YAML markers. */
const NOISE: readonly RegExp[] = [
  /^\s*$/u,
  /^\s*at\s/u,
  /^\s*[{}],?\s*$/u,
  /^\s*---\s*$/u,
  /^\s*generatedMessage: (?:true|false),?$/u,
  /^\s*code: '[A-Z_]+',?$/u,
  /^\s*duration_ms: [\d.]+$/u,
  /^\s*failureType: '\w+'$/u,
  /^\s*type: '\w+'$/u,
  /^\s*name: '\w*Error'$/u,
  /^\s*operator: '\w+',?$/u,
  /^\s*error: \|-?$/u,
  /^##\[/u,
];

/** A line of a GitHub Actions log without its job and step columns, its timestamp and its colours. */
export function logText(line: string): string {
  const columns = line.split("\t");
  const logged = columns.slice(2).join("\t");
  const text = columns.length >= 3 && TIMESTAMP.test(logged) ? logged : line;
  return text.replace(TIMESTAMP, "").replace(COLOUR, "").trimEnd();
}

function isNoise(line: string): boolean {
  return NOISE.some((pattern) => pattern.test(line));
}

function failCountOf(lines: readonly string[]): number | null {
  const counts = lines.flatMap((line) => {
    const match = FAIL_COUNT.exec(line);
    return match === null ? [] : [Number(match[1])];
  });
  return counts.at(-1) ?? null;
}

/** Each failure line, and up to MAX_LINES_PER_FAILURE lines under it that say why. */
function pickFailures(lines: readonly string[]): string[] {
  const picked: string[] = [];
  // How many lines are kept under the current failure; -1 outside one.
  let kept = -1;
  for (const line of lines) {
    if (FAILURE.test(line)) {
      picked.push(clip(line));
      kept = 0;
    } else if (kept >= 0 && NEXT_TEST.test(line)) {
      kept = -1;
    } else if (kept >= 0 && kept < MAX_LINES_PER_FAILURE && !isNoise(line)) {
      picked.push(clip(line));
      kept += 1;
    }
  }
  return picked;
}

function dedent(lines: readonly string[]): string[] {
  const indents = lines.filter((line) => line.trim() !== "").map((line) => line.length - line.trimStart().length);
  const common = indents.length === 0 ? 0 : Math.min(...indents);
  return lines.map((line) => line.slice(common));
}

function capped(lines: readonly string[], max: number): string[] {
  if (lines.length <= max) {
    return [...lines];
  }
  const shown = lines.slice(0, max - 1);
  return [...shown, `… and ${plural(lines.length - shown.length, "more line", "more lines")} in the log`];
}

export type FailedTests = { lines: string[]; failingTests: number | null };

/**
 * The failing test lines of a test log: the `✖` and `not ok` lines, where each
 * test is, and the assertion messages under them, without timestamps, stack
 * frames or colours; at most `max` lines. When the spec reporter lists its
 * failures at the end, only that list is read, so no failure is shown twice.
 */
export function failingTestLines(log: string, max: number = MAX_FAILURE_LINES): FailedTests {
  const all = log.split(/\r?\n/u).map(logText);
  const heading = all.findIndex((line) => FAILING_TESTS.test(line));
  const read = heading === -1 ? all : all.slice(heading + 1);
  return { lines: capped(dedent(pickFailures(read)), max), failingTests: failCountOf(all) };
}

// ---------------------------------------------------------------------------
// Waiting for the checks

function onHead(look: CiLook, headSha: string): boolean {
  return look.headSha !== null && sameCommit(look.headSha, headSha);
}

function settled(look: CiLook, headSha: string): boolean {
  return onHead(look, headSha) && look.checks.length > 0 && look.checks.every((check) => checkOutcome(check) !== "pending");
}

/** Why the checks on `headSha` are not all finished yet. */
export function pendingReason(look: CiLookResult, headSha: string): string {
  if (look.error !== undefined) {
    return look.error;
  }
  if (!onHead(look, headSha)) {
    return `GitHub's head of the pull request is ${look.headSha ?? "unknown"}, not ${headSha}`;
  }
  if (look.checks.length === 0) {
    return `no check has reported on ${headSha} yet`;
  }
  const running = look.checks.filter((check) => checkOutcome(check) === "pending").map((check) => check.name);
  return running.length === 0 ? "every check has finished" : `still running: ${running.join(", ")}`;
}

async function lookOnce(ci: GateCi, target: CiTarget): Promise<CiLookResult> {
  try {
    return await ci.look(target);
  } catch (error) {
    // GitHub being briefly unreachable, or the CLI failing: keep looking until the deadline.
    return { headSha: null, checks: [], error: errorText(error) };
  }
}

async function failedFinding(ci: GateCi, check: CiCheck, target: CiTarget): Promise<CiFinding> {
  try {
    const { lines, failingTests } = failingTestLines(await ci.failedLog(check, target));
    return { ...check, outcome: "failed", failingTests, lines, logError: "" };
  } catch (error) {
    // The failure still blocks; the prompt says the log could not be read.
    return { ...check, outcome: "failed", failingTests: null, lines: [], logError: errorText(error) };
  }
}

function quietFinding(check: CiCheck, outcome: CiFinding["outcome"]): CiFinding {
  return { ...check, outcome, failingTests: null, lines: [], logError: "" };
}

async function findingsOf(ci: GateCi, checks: readonly CiCheck[], target: CiTarget, finished: boolean): Promise<CiFinding[]> {
  const findings: CiFinding[] = [];
  for (const check of checks) {
    const outcome = checkOutcome(check);
    if (outcome === "failed") {
      findings.push(await failedFinding(ci, check, target));
    } else if (outcome === "pending") {
      findings.push(quietFinding(check, "pending"));
    }
  }
  const passed = checks.some((check) => checkOutcome(check) === "passed");
  if (finished && findings.length === 0 && !passed) {
    // Every check was skipped: nothing ran, so nothing passed.
    return checks.map((check) => quietFinding(check, "failed"));
  }
  return findings;
}

function checkNames(checks: readonly CiCheck[]): string {
  return checks.length > MAX_NAMES_IN_SUMMARY
    ? plural(checks.length, "check", "checks")
    : checks.map((check) => check.name).join(", ");
}

function findingsText(findings: readonly CiFinding[]): string {
  return findings.map((finding) => `${finding.name}: ${findingDetail(finding)}`).join("; ");
}

function summaryOf(status: CiStatus, checks: readonly CiCheck[], blocking: readonly CiFinding[], unfinished: string): string {
  if (status === "passed") {
    return `CI passed (${checkNames(checks)})`;
  }
  if (status === "failed") {
    return `CI failed (${findingsText(blocking)})`;
  }
  return `CI did not finish within ${unfinished}`;
}

async function reportOf(ci: GateCi, look: CiLookResult, target: CiTarget, timeoutMs: number): Promise<CiReport> {
  const finished = settled(look, target.headSha);
  const checks = onHead(look, target.headSha) ? look.checks : [];
  const blocking = await findingsOf(ci, checks, target, finished);
  let status: CiStatus = "passed";
  if (!finished) {
    status = "unfinished";
  } else if (blocking.length > 0) {
    status = "failed";
  }
  const why = blocking.length > 0 ? findingsText(blocking) : pendingReason(look, target.headSha);
  const unfinished = `${waitedFor(timeoutMs)} (${why})`;
  return { status, headSha: target.headSha, checks: [...checks], blocking, summary: summaryOf(status, checks, blocking, unfinished) };
}

/** Look until every check on the head commit has finished, or the time runs out; then say what CI found. */
export async function waitForChecks(target: CiTarget, options: CiWaitOptions): Promise<CiReport> {
  const sleep = options.sleep ?? ((ms: number) => sleepFor(ms));
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const { settings } = options;
  const deadline = now() + settings.timeoutMs;
  let delay = settings.initialDelayMs;
  let looks = 1;
  let look = await lookOnce(options.ci, target);
  while (!settled(look, target.headSha) && now() < deadline) {
    const pause = Math.max(0, Math.min(delay, deadline - now()));
    log("ci-pending", { look: looks, headSha: target.headSha, reason: pendingReason(look, target.headSha), nextLookMs: pause });
    await sleep(pause);
    delay = nextDelay(delay, settings.maxDelayMs);
    looks += 1;
    look = await lookOnce(options.ci, target);
  }
  const report = await reportOf(options.ci, look, target, settings.timeoutMs);
  log("ci-read", { looks, headSha: target.headSha, status: report.status, summary: report.summary });
  return report;
}

// ---------------------------------------------------------------------------
// GitHub, through the GitHub CLI

export type GhCiOptions = { cwd: string; bin?: string; exec?: Exec };

function textOf(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** `gh pr view --json headRefOid` output: the pull request's head commit, or null when it names none. */
export function parseHeadSha(stdout: string): string | null {
  const text = stdout.trim();
  const json: unknown = JSON.parse(text === "" ? "null" : text);
  return isObject(json) && typeof json.headRefOid === "string" && json.headRefOid !== "" ? json.headRefOid : null;
}

/** `gh pr checks --json name,state,bucket,link` output. */
export function parseChecks(stdout: string): CiCheck[] {
  const text = stdout.trim();
  const json: unknown = JSON.parse(text === "" ? "[]" : text);
  if (!Array.isArray(json)) {
    throw new TypeError(`gh pr checks printed no list of checks: ${text}`);
  }
  return json.filter(isObject).map((entry) => ({
    name: textOf(entry.name),
    state: textOf(entry.state),
    bucket: textOf(entry.bucket),
    link: textOf(entry.link),
  }));
}

/** What `gh pr checks` says when nothing has reported on the head commit yet. */
const NO_CHECKS = /no checks reported/iu;

async function ghChecks(exec: Exec, bin: string, cwd: string, pr: number): Promise<CiCheck[]> {
  const args = ["pr", "checks", String(pr), "--json", "name,state,bucket,link"];
  const result: ExecResult = await exec(bin, args, { cwd });
  const stdout = result.stdout.trim();
  // `gh` may exit non-zero while a check fails or is pending, and still print the checks.
  if (stdout.startsWith("[")) {
    return parseChecks(stdout);
  }
  const said = result.stderr.trim() || stdout;
  if (NO_CHECKS.test(said)) {
    return [];
  }
  if (result.code !== 0) {
    throw new Error(`${bin} ${args.join(" ")} exited with ${result.code}: ${said}`);
  }
  return parseChecks(stdout);
}

export type ActionsRun = { runId: string; jobId: string | undefined };

/** The GitHub Actions run (and job) a check's link points at; undefined for any other link. */
export function actionsRunOf(link: string): ActionsRun | undefined {
  const match = /\/actions\/runs\/(\d+)(?:\/jobs?\/(\d+))?/u.exec(link);
  return match === null ? undefined : { runId: match[1], jobId: match[2] };
}

/** `gh run view <run-id> [--job <job-id>] --log-failed`. */
export function failedLogArgs(run: ActionsRun): string[] {
  const job = run.jobId === undefined ? [] : ["--job", run.jobId];
  return ["run", "view", run.runId, ...job, "--log-failed"];
}

/** CI on GitHub, read through the GitHub CLI. It only reads. */
export function ghCi(options: GhCiOptions): GateCi {
  const exec = options.exec ?? execCommand;
  const bin = options.bin ?? "gh";
  const gh = (args: readonly string[]): Promise<string> => mustSucceed(exec, bin, args, { cwd: options.cwd });
  return {
    look: async (target) => ({
      headSha: parseHeadSha(await gh(["pr", "view", String(target.pr), "--json", "headRefOid"])),
      checks: await ghChecks(exec, bin, options.cwd, target.pr),
    }),
    failedLog: async (check) => {
      const run = actionsRunOf(check.link);
      return run === undefined ? "" : gh(failedLogArgs(run));
    },
  };
}

// ---------------------------------------------------------------------------
// The keyless night's stand-in CI

export type Command = { command: string; prefixArgs: readonly string[] };

/** One command the stand-in runs in the worktree. */
export type StandInStep = { label: string; command: string; args: string[] };

export type StandInOptions = {
  exec?: Exec;
  /** The environment its commands run in. Default: this process's. */
  env?: Env;
  /** How to run npm. Default: `npmCommand(env)`. */
  npm?: Command;
  /** The Node that runs the tests. Default: this one. */
  node?: string;
};

/** What a test runner passes the processes it starts; a stand-in run inside `npm test` must not inherit them. */
const TEST_RUNNER_SETTINGS: readonly string[] = ["NODE_TEST_CONTEXT", "NODE_V8_COVERAGE"];

/** `env` without the test runner's own settings. */
export function standInEnv(env: Env): Env {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !TEST_RUNNER_SETTINGS.includes(name.toUpperCase())));
}

/**
 * How to run npm without a shell. On Windows `npm` is a `.cmd` file, which
 * Node does not start without one, so npm's own script runs through `node`:
 * the script npm named in `npm_execpath` when it started this process, else
 * the one installed next to Node. With neither, plain `npm`.
 */
export function npmCommand(env: Env, node: string = process.execPath, exists: (path: string) => boolean = existsSync): Command {
  const nodeDir = dirname(node);
  const candidates = [
    nonEmpty(env.npm_execpath),
    join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js"),
    join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
  ];
  const script = candidates.find((path): path is string => path !== undefined && /\.c?js$/u.test(path) && exists(path));
  return script === undefined ? { command: "npm", prefixArgs: [] } : { command: node, prefixArgs: [script] };
}

/** The `.test.ts` files among a job's files. */
export function testFilesOf(files: readonly string[]): string[] {
  return files.filter((file) => file.endsWith(".test.ts"));
}

/**
 * What the stand-in runs: the job's own tests (when it has any; `node --test`
 * with no file would run every test), then `npm run typecheck`.
 */
export function standInSteps(testFiles: readonly string[], npm: Command, node: string = process.execPath): StandInStep[] {
  const steps: StandInStep[] = [];
  if (testFiles.length > 0) {
    steps.push({
      label: `node --test ${testFiles.join(" ")}`,
      command: node,
      args: ["--test", "--test-reporter=spec", `--test-timeout=${STAND_IN_TEST_TIMEOUT_MS}`, ...testFiles],
    });
  }
  steps.push({ label: "npm run typecheck", command: npm.command, args: [...npm.prefixArgs, "run", "typecheck"] });
  return steps;
}

/** A failed step's part of the stand-in's log: a `✖` line naming it, then what it printed. */
function stepLog(step: StandInStep, result: ExecResult): string {
  return [`✖ ${step.label} exited with ${result.code}`, result.stdout, result.stderr].filter((text) => text.trim() !== "").join("\n");
}

type StandInRun = { look: CiLook; log: string };

async function runStandIn(target: CiTarget, exec: Exec, env: Env, steps: readonly StandInStep[]): Promise<StandInRun> {
  const headSha = (await mustSucceed(exec, "git", ["rev-parse", "HEAD"], { cwd: target.worktree })).trim();
  const failed: string[] = [];
  for (const step of steps) {
    const result = await exec(step.command, step.args, { cwd: target.worktree, env });
    if (result.code !== 0) {
      failed.push(stepLog(step, result));
    }
  }
  const passed = failed.length === 0;
  const check: CiCheck = { name: STAND_IN_CHECK, state: passed ? "SUCCESS" : "FAILURE", bucket: passed ? "pass" : "fail", link: "" };
  return { look: { headSha, checks: [check] }, log: failed.join("\n") };
}

/**
 * The keyless night's CI: `npm run typecheck` and the operated job's own test
 * files, run once per commit in the worktree checked out at it, and reported
 * as one check, `test (local stand-in)`.
 */
export function standInCi(options: StandInOptions = {}): GateCi {
  const exec = options.exec ?? execCommand;
  const env = standInEnv(options.env ?? process.env);
  const npm = options.npm ?? npmCommand(env);
  const runs = new Map<string, Promise<StandInRun>>();
  const runFor = (target: CiTarget): Promise<StandInRun> => {
    const key = `${target.worktree}\n${target.headSha}`;
    const known = runs.get(key);
    if (known !== undefined) {
      return known;
    }
    const run = runStandIn(target, exec, env, standInSteps(target.testFiles, npm, options.node));
    runs.set(key, run);
    // A run that could not start is tried again on the next look.
    run.catch(() => runs.delete(key));
    return run;
  };
  return {
    look: async (target) => (await runFor(target)).look,
    failedLog: async (_check, target) => (await runFor(target)).log,
  };
}
