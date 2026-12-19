import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { crewJobNamed } from "../jobs.ts";
import { execCommand, mustSucceed, type Exec, type ExecResult } from "../surgeon/exec.ts";
import {
  actionsRunOf,
  checkOutcome,
  ciWaitSettings,
  DEFAULT_CI_MAX_POLL_SECONDS,
  DEFAULT_CI_POLL_SECONDS,
  DEFAULT_CI_TIMEOUT_SECONDS,
  failedLogArgs,
  failingTestLines,
  findingDetail,
  ghCi,
  logText,
  MAX_FAILURE_LINES,
  npmCommand,
  parseChecks,
  parseHeadSha,
  pendingReason,
  STAND_IN_CHECK,
  STAND_IN_TEST_TIMEOUT_MS,
  standInCi,
  standInEnv,
  standInSteps,
  stateWords,
  testFilesOf,
  waitedFor,
  waitForChecks,
  type CiCheck,
  type CiLook,
  type CiTarget,
  type GateCi,
} from "./ci.ts";

const HEAD = "fe4c4a647f8577cee1dda4e5b5d0f607c5000426";
const OLD = "0123456789abcdef0123456789abcdef01234567";
const TEST_LINK = "https://github.com/bilal-feroz/AfterLife/actions/runs/7/job/70";
const NAIVE_TEST = "shop/jobs/durable/fulfil-order.naive.test.ts";
const FAILING_NAME = "naive-omega is red only where an effect lands before its checkpoint: it charges or ships twice";

const TARGET: CiTarget = { pr: 9, headSha: HEAD, worktree: join("night", "worktree"), testFiles: [NAIVE_TEST] };

function check(name: string, state: string, bucket = "", link = ""): CiCheck {
  return { name, state, bucket, link };
}

const TEST_PASSED = check("test", "SUCCESS", "pass", TEST_LINK);
const SONAR_PASSED = check("SonarCloud Code Analysis", "SUCCESS", "pass", "https://sonarcloud.io/dashboard?id=x&pullRequest=9");

/** `gh run view <run-id> --log-failed` for the CI run that failed on pull request #9: job, step, timestamp, text. */
function ghLog(lines: readonly string[]): string {
  return lines.map((line) => `test\tRun npm test\t2026-12-19T03:41:00.1234567Z ${line}`).join("\n");
}

const FAILED_LOG = ghLog([
  "> afterlife@0.1.0 test",
  "\u001b[34m\u25b6 the naive port in the crash matrix\u001b[39m",
  `  \u001b[31m\u2716 ${FAILING_NAME} (5123.4ms)\u001b[39m`,
  "    AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
  "\u2714 afterlife-omega is green up to the shipment, lost replies included (900ms)",
  "\u2139 tests 412",
  "\u2139 pass 411",
  "\u2139 fail 1",
  "",
  "\u2716 failing tests:",
  "",
  "test at shop/jobs/durable/fulfil-order.naive.test.ts:278:3",
  `\u2716 ${FAILING_NAME} (5123.4ms)`,
  "  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
  "  + actual - expected",
  "  ",
  "  + []",
  "  - [",
  "  -   'after-charge-before-ack',",
  "  -   'after-shipment-before-ack'",
  "  - ]",
  "      at TestContext.<anonymous> (file:///home/runner/work/AfterLife/AfterLife/shop/jobs/durable/fulfil-order.naive.test.ts:281:5) {",
  "    generatedMessage: true,",
  "    code: 'ERR_ASSERTION',",
  "    operator: 'deepStrictEqual'",
  "  }",
  "npm error Lifecycle script `test` failed with error:",
  "npm error code 1",
  "##[error]Process completed with exit code 1.",
]);

const FAILED_LINES = [
  "test at shop/jobs/durable/fulfil-order.naive.test.ts:278:3",
  `\u2716 ${FAILING_NAME} (5123.4ms)`,
  "  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
  "  + actual - expected",
  "  + []",
  "  - [",
  "  -   'after-charge-before-ack',",
  "  -   'after-shipment-before-ack'",
  "  - ]",
];

type Logged = { event: string; detail?: Record<string, unknown> };

/** A clock that only moves when the code under test sleeps. */
function fakeClock() {
  let time = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
  };
}

/** CI that answers each look from a script (the last entry repeats; an Error is thrown), and each log by check name. */
function scriptedCi(script: readonly (CiLook | Error)[], logs: Readonly<Record<string, string | Error>> = {}) {
  let looks = 0;
  const logsRead: string[] = [];
  const ci: GateCi = {
    look: async () => {
      const answer = script[Math.min(looks, script.length - 1)];
      looks += 1;
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
    failedLog: async (failed) => {
      logsRead.push(failed.name);
      const log = Object.hasOwn(logs, failed.name) ? logs[failed.name] : "";
      if (log instanceof Error) {
        throw log;
      }
      return log;
    },
  };
  return { ci, logsRead, looks: () => looks };
}

const SETTINGS = { timeoutMs: 60_000, initialDelayMs: 10_000, maxDelayMs: 20_000 };

async function waitWith(ci: GateCi, settings = SETTINGS) {
  const clock = fakeClock();
  const logged: Logged[] = [];
  const report = await waitForChecks(TARGET, {
    ci,
    settings,
    sleep: clock.sleep,
    now: clock.now,
    log: (event, detail) => logged.push({ event, detail }),
  });
  return { report, sleeps: clock.sleeps, logged };
}

describe("CI settings and words", () => {
  it("reads the wait's timeout and pauses, with safe defaults", () => {
    assert.deepEqual(ciWaitSettings({}), {
      timeoutMs: DEFAULT_CI_TIMEOUT_SECONDS * 1000,
      initialDelayMs: DEFAULT_CI_POLL_SECONDS * 1000,
      maxDelayMs: DEFAULT_CI_MAX_POLL_SECONDS * 1000,
    });
    assert.equal(DEFAULT_CI_TIMEOUT_SECONDS, 1800);
    assert.deepEqual(ciWaitSettings({ CI_WAIT_TIMEOUT_SECONDS: "60", CI_POLL_SECONDS: "2", CI_MAX_POLL_SECONDS: "8" }), {
      timeoutMs: 60_000,
      initialDelayMs: 2_000,
      maxDelayMs: 8_000,
    });
    assert.throws(() => ciWaitSettings({ CI_WAIT_TIMEOUT_SECONDS: "0" }), /CI_WAIT_TIMEOUT_SECONDS must be a positive whole number/);
  });

  it("counts a check by its state, else by gh's bucket; failed, cancelled, timed out and unknown block", () => {
    assert.equal(checkOutcome(check("a", "SUCCESS")), "passed");
    assert.equal(checkOutcome(check("a", "skipped")), "skipped");
    assert.equal(checkOutcome(check("a", "NEUTRAL")), "skipped");
    for (const state of ["QUEUED", "IN_PROGRESS", "PENDING", "WAITING", "REQUESTED", "EXPECTED"]) {
      assert.equal(checkOutcome(check("a", state)), "pending", state);
    }
    for (const state of ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"]) {
      assert.equal(checkOutcome(check("a", state)), "failed", state);
    }
    assert.equal(checkOutcome(check("a", "", "pass")), "passed");
    assert.equal(checkOutcome(check("a", "", "skipping")), "skipped");
    assert.equal(checkOutcome(check("a", "", "pending")), "pending");
    assert.equal(checkOutcome(check("a", "", "cancel")), "failed");
    assert.equal(checkOutcome(check("a", "", "fail")), "failed");
    assert.equal(checkOutcome(check("a", "SOMETHING_NEW", "")), "failed");
  });

  it("says what a check did, and how long the wait was", () => {
    assert.equal(stateWords("TIMED_OUT"), "timed out");
    assert.equal(stateWords("CANCELLED"), "cancelled");
    assert.equal(stateWords("FAILURE"), "failed");
    assert.equal(stateWords("ERROR"), "error");
    assert.equal(stateWords("SUCCESS"), "passed");
    assert.equal(stateWords(" "), "no result");
    assert.equal(findingDetail({ state: "FAILURE", failingTests: 2 }), "2 failing tests");
    assert.equal(findingDetail({ state: "FAILURE", failingTests: 1 }), "1 failing test");
    assert.equal(findingDetail({ state: "FAILURE", failingTests: 0 }), "failed");
    assert.equal(findingDetail({ state: "CANCELLED", failingTests: null }), "cancelled");
    assert.equal(waitedFor(1_800_000), "30 minutes");
    assert.equal(waitedFor(60_000), "1 minute");
    assert.equal(waitedFor(90_000), "90 seconds");
    assert.equal(waitedFor(1_000), "1 second");
  });
});

describe("the failing test lines of a log", () => {
  it("keeps the failing tests and their assertion messages, without timestamps, colours or stack frames", () => {
    assert.deepEqual(failingTestLines(FAILED_LOG), { lines: FAILED_LINES, failingTests: 1 });
  });

  it("strips the job and step columns, the timestamp, a byte order mark and colours from a line", () => {
    assert.equal(logText("test\tRun npm test\t2026-12-19T03:41:00.1234567Z \u2716 a test"), "\u2716 a test");
    assert.equal(logText("\uFEFF2026-12-19T03:41:00Z hello  "), "hello");
    assert.equal(logText("\u001b[31m\u2716 red\u001b[39m"), "\u2716 red");
    assert.equal(logText("a\tb\tnot a timestamp"), "a\tb\tnot a timestamp");
  });

  it("reads TAP's not ok lines and their messages when there is no list of failing tests", () => {
    const tap = [
      "TAP version 13",
      "ok 1 - charges once",
      "not ok 2 - ships once",
      "  ---",
      "  duration_ms: 12.5",
      "  failureType: 'testCodeFailure'",
      "  error: |-",
      "    Expected values to be strictly equal:",
      "",
      "    2 !== 1",
      "",
      "  code: 'ERR_ASSERTION'",
      "  name: 'AssertionError'",
      "  expected: 1",
      "  actual: 2",
      "  operator: 'strictEqual'",
      "  stack: |-",
      "    TestContext.<anonymous> (file:///x.test.ts:5:10)",
      "  ...",
      "ok 3 - emails once",
      "# fail 1",
    ].join("\r\n");
    assert.deepEqual(failingTestLines(tap), {
      lines: ["not ok 2 - ships once", "    Expected values to be strictly equal:", "    2 !== 1", "  expected: 1", "  actual: 2"],
      failingTests: 1,
    });
  });

  it("keeps at most MAX_FAILURE_LINES lines, and a dozen under each failure", () => {
    const many = Array.from({ length: 60 }, (_, index) => `\u2716 test ${index + 1}`).join("\n");
    const { lines } = failingTestLines(many);
    assert.equal(MAX_FAILURE_LINES, 40);
    assert.equal(lines.length, MAX_FAILURE_LINES);
    assert.equal(lines.at(-2), "\u2716 test 39");
    assert.equal(lines.at(-1), "\u2026 and 21 more lines in the log");

    const chatty = ["\u2716 one", ...Array.from({ length: 20 }, (_, index) => `  detail ${index + 1}`)].join("\n");
    assert.equal(failingTestLines(chatty).lines.length, 13);
    assert.equal(failingTestLines(`\u2716 ${"x".repeat(500)}`).lines[0].length, 300);
    assert.deepEqual(failingTestLines(""), { lines: [], failingTests: null });
  });

  it("lines up nested failures on the left", () => {
    assert.deepEqual(failingTestLines("    \u2716 nested (1ms)\n      AssertionError: no\n").lines, ["\u2716 nested (1ms)", "  AssertionError: no"]);
  });
});

describe("waitForChecks", () => {
  it("waits until GitHub reports the head commit and every check on it has finished, then passes", async () => {
    const { ci } = scriptedCi([
      { headSha: OLD, checks: [TEST_PASSED] },
      { headSha: HEAD, checks: [] },
      { headSha: HEAD, checks: [check("test", "IN_PROGRESS", "pending"), SONAR_PASSED] },
      { headSha: HEAD.toUpperCase(), checks: [TEST_PASSED, SONAR_PASSED, check("docs", "SKIPPED", "skipping")] },
    ]);
    const { report, sleeps, logged } = await waitWith(ci);
    assert.equal(report.status, "passed");
    assert.equal(report.summary, "CI passed (test, SonarCloud Code Analysis, docs)");
    assert.deepEqual(report.blocking, []);
    assert.equal(report.headSha, HEAD);
    assert.deepEqual(sleeps, [10_000, 20_000, 20_000]);
    assert.deepEqual(
      logged.filter((entry) => entry.event === "ci-pending").map((entry) => entry.detail?.reason),
      [`GitHub's head of the pull request is ${OLD}, not ${HEAD}`, `no check has reported on ${HEAD} yet`, "still running: test"],
    );
    assert.deepEqual(logged.at(-1), {
      event: "ci-read",
      detail: { looks: 4, headSha: HEAD, status: "passed", summary: report.summary },
    });
  });

  it("names many passing checks by their number", async () => {
    const checks = ["a", "b", "c", "d"].map((name) => check(name, "SUCCESS"));
    const { report } = await waitWith(scriptedCi([{ headSha: HEAD, checks }]).ci);
    assert.equal(report.summary, "CI passed (4 checks)");
  });

  it("blocks on a check that failed, was cancelled or timed out, with the failing test lines of its log", async () => {
    const { ci, logsRead } = scriptedCi(
      [
        {
          headSha: HEAD,
          checks: [check("test", "FAILURE", "fail", TEST_LINK), SONAR_PASSED, check("lint", "CANCELLED", "cancel"), check("e2e", "TIMED_OUT", "fail")],
        },
      ],
      { test: FAILED_LOG },
    );
    const { report, sleeps } = await waitWith(ci);
    assert.equal(report.status, "failed");
    assert.equal(report.summary, "CI failed (test: 1 failing test; lint: cancelled; e2e: timed out)");
    assert.deepEqual(sleeps, []);
    assert.deepEqual(logsRead, ["test", "lint", "e2e"]);
    assert.deepEqual(
      report.blocking.map((finding) => [finding.name, finding.outcome, finding.failingTests]),
      [
        ["test", "failed", 1],
        ["lint", "failed", null],
        ["e2e", "failed", null],
      ],
    );
    assert.deepEqual(report.blocking[0].lines, FAILED_LINES);
    assert.equal(report.blocking[0].link, TEST_LINK);
    assert.equal(report.checks.length, 4);
  });

  it("blocks on a check still running when the time runs out: CI did not finish", async () => {
    const { ci, looks } = scriptedCi([{ headSha: HEAD, checks: [check("test", "IN_PROGRESS", "pending", TEST_LINK), SONAR_PASSED] }]);
    const { report, sleeps } = await waitWith(ci);
    assert.equal(report.status, "unfinished");
    assert.equal(report.summary, "CI did not finish within 1 minute (test: in progress)");
    assert.deepEqual(
      report.blocking.map((finding) => [finding.name, finding.outcome]),
      [["test", "pending"]],
    );
    assert.deepEqual(sleeps, [10_000, 20_000, 20_000, 10_000]);
    assert.equal(looks(), 5);
  });

  it("keeps looking when GitHub cannot be reached, and says why when the time runs out", async () => {
    const { ci, looks } = scriptedCi([new Error("gh: connection refused")]);
    const { report } = await waitWith(ci, { timeoutMs: 90_000, initialDelayMs: 30_000, maxDelayMs: 30_000 });
    assert.equal(report.status, "unfinished");
    assert.equal(report.summary, "CI did not finish within 90 seconds (gh: connection refused)");
    assert.deepEqual(report.checks, []);
    assert.equal(looks(), 4);

    const late = await waitWith(scriptedCi([{ headSha: null, checks: [] }]).ci);
    assert.equal(late.report.summary, `CI did not finish within 1 minute (GitHub's head of the pull request is unknown, not ${HEAD})`);
    const none = await waitWith(scriptedCi([{ headSha: HEAD, checks: [] }]).ci);
    assert.equal(none.report.summary, `CI did not finish within 1 minute (no check has reported on ${HEAD} yet)`);
  });

  it("does not pass a commit whose every check was skipped", async () => {
    const { report } = await waitWith(scriptedCi([{ headSha: HEAD, checks: [check("docs", "SKIPPED", "skipping")] }]).ci);
    assert.equal(report.status, "failed");
    assert.equal(report.summary, "CI failed (docs: skipped)");
  });

  it("still blocks on a failed check whose log could not be read, and says why", async () => {
    const { ci } = scriptedCi([{ headSha: HEAD, checks: [check("test", "FAILURE", "fail", TEST_LINK)] }], {
      test: new Error("gh run view 7 exited with 1: log not found"),
    });
    const { report } = await waitWith(ci);
    assert.equal(report.status, "failed");
    assert.equal(report.summary, "CI failed (test: failed)");
    assert.equal(report.blocking[0].logError, "gh run view 7 exited with 1: log not found");
    assert.deepEqual(report.blocking[0].lines, []);
  });

  it("says why a look is not finished", () => {
    assert.equal(pendingReason({ headSha: HEAD, checks: [TEST_PASSED] }, HEAD), "every check has finished");
    assert.equal(pendingReason({ headSha: HEAD, checks: [], error: "offline" }, HEAD), "offline");
  });
});

describe("CI on GitHub, through the GitHub CLI", () => {
  function fakeExec(answers: Readonly<Record<string, Partial<ExecResult>>>) {
    const calls: string[][] = [];
    const exec: Exec = async (command, args) => {
      calls.push([command, ...args]);
      const key = args.join(" ");
      const answer = Object.hasOwn(answers, key) ? answers[key] : { code: 1, stderr: `unexpected: ${key}` };
      return { code: 0, stdout: "", stderr: "", ...answer };
    };
    return { exec, calls };
  }

  const VIEW = "pr view 9 --json headRefOid";
  const CHECKS = "pr checks 9 --json name,state,bucket,link";

  it("reads the head commit and every check on it, also when gh exits non-zero for a pending or failed check", async () => {
    const listed = [{ name: "test", state: "IN_PROGRESS", bucket: "pending", link: TEST_LINK }, { name: "odd", state: 7 }];
    const { exec, calls } = fakeExec({
      [VIEW]: { stdout: JSON.stringify({ headRefOid: HEAD }) },
      [CHECKS]: { code: 8, stdout: `${JSON.stringify(listed)}\n` },
    });
    const ci = ghCi({ cwd: "repo", bin: "gh-test", exec });
    assert.deepEqual(await ci.look(TARGET), {
      headSha: HEAD,
      checks: [check("test", "IN_PROGRESS", "pending", TEST_LINK), check("odd", "", "", "")],
    });
    assert.deepEqual(calls, [
      ["gh-test", "pr", "view", "9", "--json", "headRefOid"],
      ["gh-test", "pr", "checks", "9", "--json", "name,state,bucket,link"],
    ]);
  });

  it("takes 'no checks reported' as no checks yet, and throws on any other failure", async () => {
    const quiet = fakeExec({
      [VIEW]: { stdout: JSON.stringify({ headRefOid: HEAD }) },
      [CHECKS]: { code: 1, stderr: "no checks reported on the 'night/2026-12-19/naive-omega' branch" },
    });
    assert.deepEqual(await ghCi({ cwd: "repo", exec: quiet.exec }).look(TARGET), { headSha: HEAD, checks: [] });
    assert.equal(quiet.calls[0][0], "gh");

    const denied = fakeExec({ [VIEW]: { stdout: JSON.stringify({ headRefOid: HEAD }) }, [CHECKS]: { code: 4, stderr: "HTTP 401" } });
    await assert.rejects(ghCi({ cwd: "repo", exec: denied.exec }).look(TARGET), /pr checks 9 .* exited with 4: HTTP 401/);
    const empty = fakeExec({ [VIEW]: { stdout: JSON.stringify({ headRefOid: HEAD }) }, [CHECKS]: { stdout: "" } });
    assert.deepEqual((await ghCi({ cwd: "repo", exec: empty.exec }).look(TARGET)).checks, []);
  });

  it("reads a failed GitHub Actions run's log with gh run view --log-failed, and no log for any other check", async () => {
    const { exec, calls } = fakeExec({ "run view 7 --job 70 --log-failed": { stdout: FAILED_LOG } });
    const ci = ghCi({ cwd: "repo", exec });
    assert.equal(await ci.failedLog(check("test", "FAILURE", "fail", TEST_LINK), TARGET), FAILED_LOG);
    assert.equal(await ci.failedLog(SONAR_PASSED, TARGET), "");
    assert.equal(calls.length, 1);
  });

  it("parses what gh prints", () => {
    assert.equal(parseHeadSha(JSON.stringify({ headRefOid: HEAD })), HEAD);
    assert.equal(parseHeadSha(JSON.stringify({ headRefOid: "" })), null);
    assert.equal(parseHeadSha(""), null);
    assert.deepEqual(parseChecks(""), []);
    assert.throws(() => parseChecks("{}"), /printed no list of checks/);
    assert.deepEqual(parseChecks('[1, {"name": "a", "state": "SUCCESS", "bucket": "pass", "link": "l"}]'), [check("a", "SUCCESS", "pass", "l")]);
    assert.deepEqual(actionsRunOf(TEST_LINK), { runId: "7", jobId: "70" });
    assert.deepEqual(actionsRunOf("https://github.com/o/r/actions/runs/7"), { runId: "7", jobId: undefined });
    assert.equal(actionsRunOf("https://sonarcloud.io/dashboard?id=x"), undefined);
    assert.deepEqual(failedLogArgs({ runId: "7", jobId: "70" }), ["run", "view", "7", "--job", "70", "--log-failed"]);
    assert.deepEqual(failedLogArgs({ runId: "7", jobId: undefined }), ["run", "view", "7", "--log-failed"]);
  });
});

describe("the keyless night's stand-in CI", () => {
  const NPM = { command: "node-bin", prefixArgs: ["npm-cli.js"] };

  type Call = { command: string; args: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv };

  function recordingExec(results: { test?: Partial<ExecResult>; typecheck?: Partial<ExecResult>; gitFails?: number } = {}) {
    const calls: Call[] = [];
    let gitFailures = results.gitFails ?? 0;
    const exec: Exec = async (command, args, options = {}) => {
      calls.push({ command, args, cwd: options.cwd, env: options.env });
      if (command === "git") {
        if (gitFailures > 0) {
          gitFailures -= 1;
          throw new Error("git could not start");
        }
        return { code: 0, stdout: `${HEAD}\n`, stderr: "" };
      }
      const answer = args.includes("--test") ? results.test : results.typecheck;
      return { code: 0, stdout: "", stderr: "", ...answer };
    };
    return { exec, calls };
  }

  it("runs only the job's own test files and npm run typecheck, never the whole npm test", async () => {
    assert.deepEqual(testFilesOf(crewJobNamed("naive-omega").files), [NAIVE_TEST]);
    const { exec, calls } = recordingExec();
    const env = { PATH: "/bin", NODE_TEST_CONTEXT: "child-v8", node_v8_coverage: "/coverage" };
    const ci = standInCi({ exec, env, npm: NPM, node: "node-bin" });
    assert.deepEqual(await ci.look(TARGET), { headSha: HEAD, checks: [check(STAND_IN_CHECK, "SUCCESS", "pass")] });
    assert.deepEqual(
      calls.map((call) => [call.command, ...call.args]),
      [
        ["git", "rev-parse", "HEAD"],
        ["node-bin", "--test", "--test-reporter=spec", `--test-timeout=${STAND_IN_TEST_TIMEOUT_MS}`, NAIVE_TEST],
        ["node-bin", "npm-cli.js", "run", "typecheck"],
      ],
    );
    assert.ok(calls.every((call) => call.cwd === TARGET.worktree));
    assert.ok(calls.every((call) => !call.args.includes("test")), "no npm test");
    assert.deepEqual(calls[1].env, { PATH: "/bin" });

    // The same commit is checked once: a second look reads the first run.
    assert.deepEqual((await ci.look(TARGET)).checks, [check(STAND_IN_CHECK, "SUCCESS", "pass")]);
    assert.equal(await ci.failedLog(check(STAND_IN_CHECK, "SUCCESS"), TARGET), "");
    assert.equal(calls.length, 3);
  });

  it("fails when a test or the typecheck fails, and its log keeps what each printed", async () => {
    const { exec } = recordingExec({
      test: { code: 1, stdout: "\u2716 charges once (3ms)\n  AssertionError [ERR_ASSERTION]: 2 !== 1\n\u2139 fail 1\n" },
      typecheck: { code: 2, stdout: "x.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.\n" },
    });
    const ci = standInCi({ exec, env: {}, npm: NPM, node: "node-bin" });
    const { report } = await waitWith(ci);
    assert.equal(report.status, "failed");
    assert.equal(report.summary, `CI failed (${STAND_IN_CHECK}: 1 failing test)`);
    assert.deepEqual(report.blocking[0].lines, [
      `\u2716 node --test ${NAIVE_TEST} exited with 1`,
      "\u2716 charges once (3ms)",
      "  AssertionError [ERR_ASSERTION]: 2 !== 1",
      "\u2716 npm run typecheck exited with 2",
      "x.ts(1,1): error TS2322: Type 'string' is not assignable to type 'number'.",
    ]);
  });

  it("runs only the typecheck for a job without test files, and tries again a run that could not start", async () => {
    const { exec, calls } = recordingExec({ gitFails: 1 });
    const ci = standInCi({ exec, env: {}, npm: NPM, node: "node-bin" });
    const target = { ...TARGET, testFiles: testFilesOf(["shop/jobs/legacy/fulfil-order.ts"]) };
    await assert.rejects(ci.look(target), /git could not start/);
    assert.equal((await ci.look(target)).checks[0].state, "SUCCESS");
    assert.deepEqual(
      calls.map((call) => [call.command, ...call.args]),
      [
        ["git", "rev-parse", "HEAD"],
        ["git", "rev-parse", "HEAD"],
        ["node-bin", "npm-cli.js", "run", "typecheck"],
      ],
    );
    assert.deepEqual(standInSteps([], NPM, "node-bin"), [{ label: "npm run typecheck", command: "node-bin", args: ["npm-cli.js", "run", "typecheck"] }]);
  });

  it("drops the test runner's own settings from the environment", () => {
    assert.deepEqual(standInEnv({ PATH: "/bin", NODE_TEST_CONTEXT: "child", NODE_V8_COVERAGE: "/c", HOME: undefined }), {
      PATH: "/bin",
      HOME: undefined,
    });
  });

  it("runs npm's own script through node, so no shell is needed on Windows", () => {
    const node = join("opt", "node", "bin", "node");
    const nodeDir = dirname(node);
    const besideNode = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    const unixLayout = join(nodeDir, "..", "lib", "node_modules", "npm", "bin", "npm-cli.js");
    const named = join("home", "npm", "bin", "npm-cli.js");
    assert.deepEqual(npmCommand({ npm_execpath: named }, node, (path) => path === named), { command: node, prefixArgs: [named] });
    assert.deepEqual(npmCommand({}, node, (path) => path === besideNode), { command: node, prefixArgs: [besideNode] });
    assert.deepEqual(npmCommand({ npm_execpath: join("usr", "bin", "npm") }, node, (path) => path === unixLayout || path.endsWith("npm")), {
      command: node,
      prefixArgs: [unixLayout],
    });
    assert.deepEqual(npmCommand({}, node, () => false), { command: "npm", prefixArgs: [] });
  });
});

describe("the stand-in CI, for real", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-stand-in-ci-"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  /** A tiny project with a typecheck script and one test file, committed, as a worktree would be. */
  async function project(name: string, testBody: string): Promise<CiTarget> {
    const root = join(dir, name);
    const git = (args: readonly string[]) => mustSucceed(execCommand, "git", args, { cwd: root });
    mkdirSync(root, { recursive: true });
    const pkg = { name: `stand-in-${name}`, version: "0.0.0", private: true, type: "module", scripts: { typecheck: "node --version" } };
    writeFileSync(join(root, "package.json"), JSON.stringify(pkg));
    writeFileSync(join(root, "job.test.ts"), `import { it } from "node:test";\nimport assert from "node:assert/strict";\n${testBody}\n`);
    writeFileSync(join(root, "other.test.ts"), 'import { it } from "node:test";\nit("is not the job\'s", () => { throw new Error("ran a test that is not the job\'s"); });\n');
    await git(["init", "--quiet"]);
    for (const [key, value] of [
      ["commit.gpgsign", "false"],
      ["user.name", "Seed"],
      ["user.email", "seed@example.invalid"],
    ]) {
      await git(["config", key, value]);
    }
    await git(["add", "-A"]);
    await git(["commit", "--quiet", "-m", "seed"]);
    const headSha = (await git(["rev-parse", "HEAD"])).trim();
    return { pr: 1, headSha, worktree: root, testFiles: ["job.test.ts"] };
  }

  it("passes a commit whose own tests and typecheck pass, and fails one with a failing test, naming it", { timeout: 120_000 }, async () => {
    const ci = standInCi();
    const green = await project("green", 'it("charges once", () => { assert.equal(1, 1); });');
    const passed = await waitForChecks(green, { ci, settings: SETTINGS });
    assert.equal(passed.status, "passed", JSON.stringify(passed));
    assert.equal(passed.summary, `CI passed (${STAND_IN_CHECK})`);

    const red = await project("red", 'it("charges once", () => { assert.equal(2, 1); });');
    const failed = await waitForChecks(red, { ci, settings: SETTINGS });
    assert.equal(failed.status, "failed", JSON.stringify(failed));
    assert.equal(failed.summary, `CI failed (${STAND_IN_CHECK}: 1 failing test)`);
    const lines = failed.blocking[0].lines;
    assert.ok(lines.some((line) => /^\u2716 charges once/.test(line)), lines.join("\n"));
    assert.ok(lines.some((line) => line.includes("AssertionError")), lines.join("\n"));
    assert.ok(lines.every((line) => !line.includes("not the job's")), lines.join("\n"));
  });
});
