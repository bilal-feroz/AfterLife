import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Hands } from "../keyless.ts";
import { checkArgsOf, checkExitCode, checkLine, operableJob, runCheckScript } from "./check-pr.ts";
import type { PullRequestCheck } from "./gate.ts";

const NIGHT = "2026-12-19";

describe("check-pr's arguments", () => {
  it("takes --pr, --night and --job", () => {
    assert.deepEqual(checkArgsOf(["--pr", "9", "--night", NIGHT, "--job", "naive-omega"]), { pr: 9, night: NIGHT, job: "naive-omega" });
  });

  it("refuses a missing or malformed pull request number, night or job, and unknown arguments", () => {
    assert.throws(() => checkArgsOf(["--night", NIGHT, "--job", "naive-omega"]), /--pr must be a pull request number, got nothing/);
    for (const pr of ["0", "9.5", "nine", " "]) {
      assert.throws(() => checkArgsOf(["--pr", pr, "--night", NIGHT, "--job", "naive-omega"]), /--pr must be a pull request number/, pr);
    }
    assert.throws(() => checkArgsOf(["--pr", "9", "--job", "naive-omega"]), /--night YYYY-MM-DD is required/);
    assert.throws(() => checkArgsOf(["--pr", "9", "--night", "19/12/2026", "--job", "naive-omega"]), /night must be YYYY-MM-DD/);
    assert.throws(() => checkArgsOf(["--pr", "9", "--night", NIGHT]), /--job is required/);
    assert.throws(() => checkArgsOf(["--pr", "9", "--night", NIGHT, "--job", "naive-omega", "--merge"]));
    assert.throws(() => checkArgsOf(["9"]));
  });

  it("takes only a job the Surgeon operates on", () => {
    assert.equal(operableJob("naive-omega").id, "naive-omega");
    assert.throws(() => operableJob("legacy"), /legacy is not operable, so no surgery opened a pull request for it/);
    assert.throws(() => operableJob("nobody"), /no registered job is called nobody/);
  });
});

describe("check-pr's verdict", () => {
  const red: PullRequestCheck = {
    pr: 9,
    branch: `night/${NIGHT}/naive-omega`,
    headSha: "fe4c4a647f8577cee1dda4e5b5d0f607c5000426",
    verdict: "red",
    summary: "pull request #9 red: CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues",
    analysis: { status: "NONE", polls: 1, reason: "r" },
    findings: null,
    promptFile: join("w", ".afterlife", "gate-9-check.md"),
  };

  it("prints one JSON line with the verdict, what CI said and where the fix prompt is", () => {
    assert.deepEqual(checkLine(red), {
      actor: "gatekeeper",
      event: "pull_request_checked",
      pr: 9,
      branch: red.branch,
      headSha: red.headSha,
      verdict: "red",
      summary: red.summary,
      ci: null,
      prompt: red.promptFile,
    });
    const ci = { status: "failed" as const, headSha: red.headSha, checks: [], blocking: [], summary: "CI failed (test: 1 failing test)" };
    const findings = { qualityGate: { status: "OK" as const, conditions: [] }, issues: [], rules: {}, redCells: [], measures: {}, ci };
    assert.equal(checkLine({ ...red, findings }).ci, "CI failed (test: 1 failing test)");
  });

  it("exits 0 only for a green verdict", () => {
    assert.equal(checkExitCode({ verdict: "green" }), 0);
    assert.equal(checkExitCode({ verdict: "red" }), 1);
    assert.equal(checkExitCode({ verdict: "no-verdict" }), 1);
  });
});

describe("runCheckScript", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-check-pr-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

  it("refuses a job that is not operable before making any hands", async () => {
    const hands = async (): Promise<Hands> => {
      throw new Error("the hands were not needed");
    };
    await assert.rejects(
      runCheckScript(["--pr", "9", "--night", NIGHT, "--job", "legacy"], { root, env: {}, log: () => {}, hands }),
      /legacy is not operable/,
    );
  });

  it("asks for the night's hands and stops its SonarQube again, even when the check cannot be made", async () => {
    const asked: string[] = [];
    let closed = 0;
    const hands = async (night: string): Promise<Hands> => {
      asked.push(night);
      return {
        mode: "keyless",
        // Not a git repository: the branch cannot be found or fetched.
        repo: root,
        env: {},
        sonar: async () => ({
          env: { SONAR_HOST: "http://127.0.0.1:9" },
          close: async () => {
            closed += 1;
          },
        }),
      };
    };
    const runMatrix = async () => {
      throw new Error("the matrix was not needed");
    };
    await assert.rejects(
      runCheckScript(["--pr", "9", "--night", NIGHT, "--job", "naive-omega"], { root, env: {}, log: () => {}, hands, runMatrix }),
      /git/,
    );
    assert.deepEqual(asked, [NIGHT]);
    assert.equal(closed, 1);
  });
});
