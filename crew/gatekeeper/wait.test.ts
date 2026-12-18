import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { reply, sonarError, startFakeSonar } from "./fake-sonar.ts";
import { SonarHttpError, type SonarClient, type SonarPullRequest } from "./sonar.ts";
import {
  analysisOf,
  DEFAULT_MAX_POLL_SECONDS,
  DEFAULT_POLL_SECONDS,
  DEFAULT_WAIT_TIMEOUT_SECONDS,
  errorText,
  nextDelay,
  sameCommit,
  waitForAnalysis,
  waitSettings,
} from "./wait.ts";

type Logged = { event: string; detail?: Record<string, unknown> };

/** The pull request's head commit. */
const HEAD = "fe4c4a647f8577cee1dda4e5b5d0f607c5000426";
/** The main branch's latest commit. */
const MAIN = "28def606553a214e854c6bfb6e22e4614ea2df40";
/** The pull request's previous head. */
const OLD = "0123456789abcdef0123456789abcdef01234567";

/** A clock that only moves when the code under test sleeps. */
function fakeClock(): { now: () => number; sleep: (ms: number) => Promise<void>; sleeps: number[] } {
  let time = 1_000_000;
  const sleeps: number[] = [];
  return {
    now: () => time,
    sleep: async (ms) => {
      sleeps.push(ms);
      time += ms;
    },
    sleeps,
  };
}

/** A client whose `pullRequests` answers from a script, one entry per call; the last entry repeats. */
function scripted(answers: readonly (SonarPullRequest[] | Error)[]): { sonar: Pick<SonarClient, "pullRequests">; calls: () => number } {
  let calls = 0;
  const sonar: Pick<SonarClient, "pullRequests"> = {
    pullRequests: async () => {
      calls += 1;
      const answer = answers[Math.min(calls - 1, answers.length - 1)];
      if (answer instanceof Error) {
        throw answer;
      }
      return answer;
    },
  };
  return { sonar, calls: () => calls };
}

function listed(key: string, commitSha: string | null): SonarPullRequest {
  return {
    key,
    branch: `night/2026-12-18/job-${key}`,
    base: "main",
    qualityGateStatus: "OK",
    analysisDate: "2026-12-18T17:28:27+0000",
    commitSha,
  };
}

function recorder(): { log: (event: string, detail?: Record<string, unknown>) => void; logged: Logged[] } {
  const logged: Logged[] = [];
  return { log: (event, detail) => logged.push({ event, detail }), logged };
}

describe("waitForAnalysis", () => {
  it("returns at once when SonarQube already analysed the pull request's head commit", async () => {
    const clock = fakeClock();
    const { sonar, calls } = scripted([[listed("17", MAIN), listed("7", HEAD.toUpperCase())]]);
    const result = await waitForAnalysis(7, HEAD, { sonar, sleep: clock.sleep, now: clock.now, env: {} });
    assert.deepEqual(result, { status: "ANALYSED", pullRequest: listed("7", HEAD.toUpperCase()), polls: 1 });
    assert.deepEqual(clock.sleeps, []);
    assert.equal(calls(), 1);
  });

  it("never takes another pull request's analysis of the same commit, and reports NONE when the time runs out", async () => {
    const clock = fakeClock();
    const { log, logged } = recorder();
    // Pull requests 17 and 70 were analysed at the very commit we wait for; ours (7) only at its previous head.
    const { sonar } = scripted([[listed("17", HEAD), listed("70", HEAD), listed("7", OLD)]]);
    const settings = { timeoutMs: 20_000, initialDelayMs: 5_000, maxDelayMs: 60_000 };
    const result = await waitForAnalysis("7", HEAD, { sonar, settings, sleep: clock.sleep, now: clock.now, log });
    assert.deepEqual(result, {
      status: "NONE",
      polls: 4,
      reason: `SonarQube reported no analysis of ${HEAD} within 20 s (pull request #7 was last analysed at ${OLD}, not ${HEAD})`,
    });
    // Never sleeps past the deadline.
    assert.deepEqual(clock.sleeps, [5_000, 10_000, 5_000]);
    assert.equal(logged.at(-1)?.event, "analysis-missing");
  });

  it("polls with backoff through errors, a missing entry and an older commit", async () => {
    const clock = fakeClock();
    const { log, logged } = recorder();
    const { sonar } = scripted([
      new SonarHttpError("SonarQube api/project_pull_requests/list answered 503: Service unavailable", 503),
      [listed("17", HEAD)],
      [listed("7", OLD), listed("17", HEAD)],
      [listed("7", HEAD), listed("17", HEAD)],
    ]);
    const settings = { timeoutMs: 600_000, initialDelayMs: 5_000, maxDelayMs: 12_000 };
    const result = await waitForAnalysis(7, HEAD, { sonar, settings, sleep: clock.sleep, now: clock.now, log });
    assert.deepEqual(result, { status: "ANALYSED", pullRequest: listed("7", HEAD), polls: 4 });
    assert.deepEqual(clock.sleeps, [5_000, 10_000, 12_000]);
    assert.deepEqual(
      logged.map((entry) => [entry.event, entry.detail?.reason]),
      [
        ["analysis-pending", "SonarQube api/project_pull_requests/list answered 503: Service unavailable"],
        ["analysis-pending", "SonarQube lists no analysis of pull request #7 yet"],
        ["analysis-pending", `pull request #7 was last analysed at ${OLD}, not ${HEAD}`],
        ["analysis-found", undefined],
      ],
    );
    assert.equal(logged[3].detail?.analysisDate, "2026-12-18T17:28:27+0000");
  });

  it("uses real timers when none are given", async () => {
    const { sonar, calls } = scripted([[]]);
    const settings = { timeoutMs: 30, initialDelayMs: 10, maxDelayMs: 10 };
    const started = Date.now();
    const result = await waitForAnalysis(7, HEAD, { sonar, settings });
    assert.equal(result.status, "NONE");
    assert.ok(Date.now() - started >= 25);
    assert.ok(calls() >= 2);
  });

  it("reads SonarQube's pull request list through the real client when none is given", async () => {
    let calls = 0;
    const server = await startFakeSonar({
      "api/project_pull_requests/list": () => {
        calls += 1;
        if (calls === 1) {
          return sonarError(503, "Service unavailable");
        }
        return reply({
          pullRequests: [
            {
              key: "1",
              branch: "build/t09-surgeon",
              base: "main",
              status: { qualityGateStatus: "OK", bugs: 0, vulnerabilities: 0, codeSmells: 0 },
              analysisDate: "2026-12-18T17:28:27+0000",
              commit: { sha: HEAD },
            },
            {
              key: "9",
              branch: "night/2026-12-18/legacy",
              base: "main",
              status: { qualityGateStatus: "ERROR" },
              analysisDate: "2026-12-18T17:40:00+0000",
              commit: { sha: HEAD },
            },
          ],
        });
      },
    });
    try {
      const clock = fakeClock();
      const env = { SONAR_HOST: server.url, SONAR_PROJECT_KEY: "acme_shop", SONAR_POLL_SECONDS: "2" };
      const result = await waitForAnalysis(9, HEAD, { env, sleep: clock.sleep, now: clock.now });
      assert.deepEqual(result, {
        status: "ANALYSED",
        pullRequest: {
          key: "9",
          branch: "night/2026-12-18/legacy",
          base: "main",
          qualityGateStatus: "ERROR",
          analysisDate: "2026-12-18T17:40:00+0000",
          commitSha: HEAD,
        },
        polls: 2,
      });
      assert.deepEqual(clock.sleeps, [2_000]);
      assert.deepEqual(
        server.requests.map((request) => [request.path, request.query]),
        [
          ["api/project_pull_requests/list", { project: "acme_shop" }],
          ["api/project_pull_requests/list", { project: "acme_shop" }],
        ],
      );
    } finally {
      await server.close();
    }
  });
});

describe("analysisOf", () => {
  it("matches the pull request by its number, then the commit", () => {
    assert.deepEqual(analysisOf([listed("70", HEAD), listed(" 7 ", HEAD)], 7, HEAD), { found: listed(" 7 ", HEAD), reason: "" });
    assert.deepEqual(analysisOf([listed("70", HEAD)], "7", HEAD), {
      found: undefined,
      reason: "SonarQube lists no analysis of pull request #7 yet",
    });
    assert.deepEqual(analysisOf([listed("7", null)], 7, HEAD), {
      found: undefined,
      reason: `pull request #7 was last analysed at an unknown commit, not ${HEAD}`,
    });
  });
});

describe("wait settings", () => {
  it("reads the environment with defaults", () => {
    assert.deepEqual(waitSettings({}), {
      timeoutMs: DEFAULT_WAIT_TIMEOUT_SECONDS * 1000,
      initialDelayMs: DEFAULT_POLL_SECONDS * 1000,
      maxDelayMs: DEFAULT_MAX_POLL_SECONDS * 1000,
    });
    assert.deepEqual(
      waitSettings({ SONAR_WAIT_TIMEOUT_SECONDS: "60", SONAR_POLL_SECONDS: "1", SONAR_MAX_POLL_SECONDS: "8" }),
      { timeoutMs: 60_000, initialDelayMs: 1_000, maxDelayMs: 8_000 },
    );
    assert.throws(() => waitSettings({ SONAR_POLL_SECONDS: "soon" }), RangeError);
  });

  it("doubles the pause up to the cap and compares commits loosely", () => {
    assert.equal(nextDelay(5_000, 60_000), 10_000);
    assert.equal(nextDelay(40_000, 60_000), 60_000);
    assert.equal(sameCommit(" ABC ", "abc"), true);
    assert.equal(sameCommit("abc", "abd"), false);
    assert.equal(sameCommit(null, "abc"), false);
    assert.equal(errorText(new Error("boom")), "boom");
    assert.equal(errorText("plain"), "plain");
  });
});
