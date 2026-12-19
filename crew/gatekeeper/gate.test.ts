import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSubagentSessionStore } from "@future-agi/omega-core";
import { execCommand, mustSucceed } from "../surgeon/exec.ts";
import { fakeAttempts, fakeSessionId, FIXTURES_DIR } from "../surgeon/fake-tirion.ts";
import type { PullRequests } from "../surgeon/github.ts";
import { operate, surgeryPaths } from "../surgeon/operate.ts";
import type { LogEntry } from "../surgeon/support.ts";
import type { MatrixRow, SurgeonJob } from "../surgeon/task-file.ts";
import { reply, sonarError, startFakeSonar, type FakeSonar, type FakeSonarQuery, type FakeSonarRequest } from "./fake-sonar.ts";
import type { CiReport, GateCi } from "./ci.ts";
import {
  checkPromptPath,
  checkPullRequest,
  fixCommitMessage,
  gate,
  gateRecordPath,
  MAX_ROUNDS,
  mergeModeOf,
  resumableSessionName,
  roundTrailerValue,
  roundVerdict,
  stillRedReason,
  verdictOf,
  verdictWords,
  type GateOptions,
  type GateRecord,
  type RoundFindings,
  type RunMatrix,
} from "./gate.ts";
import { READY_LABEL, type GateGitHub, type PullRequestState } from "./github.ts";
import { noteComment, renderPassNote } from "./note.ts";
import type { QualityGateStatus, SonarIssue } from "./sonar.ts";

const NIGHT = "2026-12-18";
const SESSION = `surgeon-${NIGHT}-legacy`;
const BRANCH = `night/${NIGHT}/legacy`;
const KEY = "bilal-feroz_AfterLife";
const PR = 101;
const JOB_FILE = join("shop", "jobs", "legacy", "fulfil-order.ts");

const GREEN_ROW: MatrixRow = {
  job: "legacy",
  point: "after-charge-before-ack",
  invariants: [{ name: "charge-at-most-once", ok: true, detail: "" }],
  ok: true,
};

const RED_ROW: MatrixRow = {
  job: "legacy",
  point: "after-charge-before-ack",
  invariants: [{ name: "charge-at-most-once", ok: false, detail: "ord_1 has 2 successful charges ($49.99 extra)" }],
  ok: false,
};

const CONDITIONS: Record<QualityGateStatus, Record<string, string>[]> = {
  ERROR: [{ status: "ERROR", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "62.5" }],
  OK: [{ status: "OK", metricKey: "new_coverage", comparator: "LT", errorThreshold: "80", actualValue: "91.0" }],
  NONE: [],
};

const ISSUES = [
  {
    key: "I1",
    rule: "typescript:S1854",
    severity: "MAJOR",
    component: `${KEY}:shop/jobs/legacy/fulfil-order.ts`,
    line: 12,
    message: 'Remove this useless assignment to variable "charge".',
  },
  {
    key: "I2",
    rule: "typescript:S9999",
    severity: "MINOR",
    component: `${KEY}:shop/jobs/legacy/fulfil-order.ts`,
    line: 30,
    message: "A rule the fake does not know.",
  },
];

/** A new MAJOR code smell, as SonarQube Cloud reported on a pull request whose gate passed. */
const MAJOR_ISSUE = {
  key: "N1",
  rule: "typescript:S8786",
  severity: "MAJOR",
  impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "MEDIUM" }],
  component: `${KEY}:crew/gatekeeper/sonar.ts`,
  line: 370,
  message: "Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking.",
};

/** New issues that don't block: MINOR, INFO, and one with only a LOW impact. */
const MINOR_ISSUES = [
  {
    key: "M1",
    rule: "typescript:S1192",
    severity: "MINOR",
    component: `${KEY}:shop/jobs/legacy/fulfil-order.ts`,
    line: 8,
    message: "Define a constant instead of duplicating this literal 3 times.",
  },
  {
    key: "M2",
    rule: "typescript:S1135",
    severity: "INFO",
    component: `${KEY}:shop/jobs/legacy/fulfil-order.ts`,
    line: 2,
    message: 'Complete the task associated to this "TODO" comment.',
  },
  {
    key: "M3",
    rule: "typescript:S7764",
    impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "LOW" }],
    component: `${KEY}:shop/jobs/legacy/fulfil-order.ts`,
    line: 20,
    message: "Prefer `globalThis` over `window`.",
  },
];

/** `typescript:S1854` as SonarQube Cloud shows it to anonymous callers: no description. */
const ANONYMOUS_RULE = {
  key: "typescript:S1854",
  repo: "typescript",
  name: "Unused assignments should be removed",
  severity: "MAJOR",
  type: "CODE_SMELL",
  impacts: [{ softwareQuality: "MAINTAINABILITY", severity: "MEDIUM" }],
};

/** The same rule for a caller with a token: with its description. */
const SIGNED_IN_RULE = {
  ...ANONYMOUS_RULE,
  descriptionSections: [{ key: "root_cause", content: "<p>A dead store wastes work.</p>" }],
};

/** The previous head of the pull request, which SonarQube analysed before the push. */
const OLD_HEAD = "0123456789abcdef0123456789abcdef01234567";

/** What a round that passes says. */
const GREEN = "CI passed (test), quality gate OK, crash matrix green, no blocking new issues";
const TEST_LINK = "https://github.com/bilal-feroz/AfterLife/actions/runs/7/job/70";
const FAILING_TEST = "naive-omega is red only where an effect lands before its checkpoint: it charges or ships twice";
/** `gh run view --log-failed` of the failed run: job, step and timestamp, then the line. */
const CI_LOG = [
  "\u2139 fail 1",
  "\u2716 failing tests:",
  "",
  `\u2716 ${FAILING_TEST} (5123.4ms)`,
  "  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:",
]
  .map((line) => `test\tRun npm test\t2026-12-19T03:41:00.1234567Z ${line}`)
  .join("\n");

/** CI kept in memory: one check, `test`, whose state for each head commit comes from `stateFor`; GitHub's head comes from `headFor`. */
function fakeCi(stateFor: (sha: string) => string = () => "SUCCESS", headFor: (sha: string) => string = (sha) => sha) {
  const looked: string[] = [];
  const ci: GateCi = {
    look: async (target) => {
      looked.push(target.headSha);
      return { headSha: headFor(target.headSha), checks: [{ name: "test", state: stateFor(target.headSha), bucket: "", link: TEST_LINK }] };
    },
    failedLog: async () => CI_LOG,
  };
  return { ci, looked };
}

/** What the fake SonarQube Cloud says about the pushed branch. */
type Scenario = {
  /** The quality gate of the analysed commit. */
  gateFor: (sha: string) => QualityGateStatus;
  /** The new issues of the analysed commit, as `api/issues/search` returns them. */
  issuesFor: (sha: string) => readonly Record<string, unknown>[];
  /** Whether SonarQube has analysed the pushed head; if not, it still lists the pull request at an older commit. */
  analysed: boolean;
  /** Whether `api/measures/component` answers. */
  measures: boolean;
};

function git(cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(execCommand, "git", args, { cwd });
}

/** A repo with the legacy job on `main`, pushed to a bare remote; `.gitignore` lists `.afterlife/` like the real repo. */
async function seedRepo(root: string): Promise<{ repo: string; remote: string }> {
  const repo = join(root, "repo");
  const remote = join(root, "remote.git");
  await git(root, ["init", "--quiet", "--bare", remote]);
  await git(root, ["init", "--quiet", "-b", "main", repo]);
  const config = [
    ["core.autocrlf", "false"],
    ["commit.gpgsign", "false"],
    ["user.name", "Seed"],
    ["user.email", "seed@example.invalid"],
  ];
  for (const [key, value] of config) {
    await git(repo, ["config", key, value]);
  }
  mkdirSync(join(repo, "shop", "jobs", "legacy"), { recursive: true });
  copyFileSync(join(FIXTURES_DIR, "legacy-job.before.txt"), join(repo, JOB_FILE));
  writeFileSync(join(repo, ".gitignore"), ".afterlife/\n");
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "--quiet", "-m", "seed"]);
  await git(repo, ["remote", "add", "origin", remote]);
  await git(repo, ["push", "--quiet", "origin", "main"]);
  return { repo, remote };
}

/** One entry of `api/project_pull_requests/list`, shaped like SonarQube Cloud's. */
function listedPullRequest(key: string, sha: string, gate: QualityGateStatus): Record<string, unknown> {
  return {
    key,
    branch: `branch-${key}`,
    base: "main",
    status: { qualityGateStatus: gate, bugs: 0, vulnerabilities: 0, codeSmells: 0 },
    analysisDate: "2026-12-18T03:00:00+0000",
    commit: { sha },
  };
}

function legacyJob(): SurgeonJob {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, "legacy-job.json"), "utf8")) as SurgeonJob;
}

/**
 * GitHub kept in memory: a pull request's state, labels and comments, and what
 * was merged (with the squash commit's body), commented on or labelled. After
 * `crashOnNextLabel()`, the next label "kills the crew" before it is added.
 */
function fakeGitHub(state: PullRequestState = "OPEN", labels: string[] = []) {
  const merges: { pr: number; headSha: string }[] = [];
  const mergeNotes: string[] = [];
  const comments: { pr: number; body: string }[] = [];
  const labelled: { pr: number; label: string }[] = [];
  let current = state;
  let crashOnLabel = false;
  const github: GateGitHub = {
    view: async (pr) => ({
      state: current,
      labels: [...labels],
      comments: comments.filter((comment) => comment.pr === pr).map((comment) => comment.body),
    }),
    merge: async (pr, headSha, body) => {
      merges.push({ pr, headSha });
      mergeNotes.push(body);
      current = "MERGED";
    },
    comment: async (pr, body) => {
      comments.push({ pr, body });
    },
    addLabel: async (pr, label) => {
      if (crashOnLabel) {
        crashOnLabel = false;
        throw new Error("crew killed right before the label");
      }
      labelled.push({ pr, label });
      labels.push(label);
    },
  };
  const crashOnNextLabel = (): void => {
    crashOnLabel = true;
  };
  return { github, merges, mergeNotes, comments, labelled, crashOnNextLabel };
}

/** A crash matrix that answers from a script, one entry per run (the last repeats); an Error entry is thrown. */
function matrix(script: readonly (readonly MatrixRow[] | Error)[]) {
  const runs: { job: string; branch: string; worktree: string }[] = [];
  const runMatrix: RunMatrix = async (job, branch, worktree) => {
    runs.push({ job: job.id, branch, worktree });
    const answer = script[Math.min(runs.length - 1, script.length - 1)];
    if (answer instanceof Error) {
      throw answer;
    }
    return answer;
  };
  return { runMatrix, runs };
}

/** A clock that only moves when the Gatekeeper sleeps between SonarQube polls. */
function fakeClock() {
  let time = 0;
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

describe("gate", () => {
  let sonar: FakeSonar;
  let scenario: Scenario;
  let root: string;
  let repo: string;
  let remote: string;
  let mainSha: string;
  let logs: LogEntry[];

  /** The commit the remote has for the branch: what SonarQube analyses. */
  async function remoteHead(): Promise<string> {
    return (await git(remote, ["rev-parse", `refs/heads/${BRANCH}`])).trim();
  }

  async function branchHead(): Promise<string> {
    return (await git(repo, ["rev-parse", BRANCH])).trim();
  }

  async function branchCommits(): Promise<number> {
    return Number((await git(repo, ["rev-list", "--count", `main..${BRANCH}`])).trim());
  }

  function env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      TIRION_BIN: join(import.meta.dirname, "..", "surgeon", "fake-tirion.ts"),
      TIRION_HOME: join(root, "tirion-home"),
      TIRION_PASS_ENV: "FAKE_TIRION_COST_MICROS",
      FAKE_TIRION_COST_MICROS: "250000",
      TIRION_TIMEOUT_SECONDS: "60",
      SONAR_HOST: sonar.url,
      SONAR_PROJECT_KEY: KEY,
      ...extra,
    };
  }

  function options(runMatrix: RunMatrix, github: GateGitHub, extra: Record<string, string> = {}, more: Partial<GateOptions> = {}): GateOptions {
    return {
      runMatrix,
      github,
      env: env(extra),
      log: (entry) => {
        logs.push(entry);
      },
      ci: fakeCi().ci,
      ...more,
    };
  }

  function input(pr = PR) {
    return { night: NIGHT, pr, sessionId: SESSION, job: legacyJob(), repo };
  }

  function readRecord(pr = PR): GateRecord {
    return JSON.parse(readFileSync(gateRecordPath(repo, NIGHT, pr), "utf8")) as GateRecord;
  }

  function events(name: string): LogEntry[] {
    return logs.filter((entry) => entry.event === name);
  }

  function attempts(): number {
    return fakeAttempts(env().TIRION_HOME, SESSION);
  }

  before(async () => {
    sonar = await startFakeSonar({
      "api/project_pull_requests/list": async () => {
        const head = await remoteHead();
        // Other pull requests, one of them analysed at this very commit, so a match on the commit alone would be wrong.
        // The tests' own pull requests (101, and 102 where a second one is needed) are on the same branch.
        const ours = [PR, 102].map((key) =>
          listedPullRequest(String(key), scenario.analysed ? head : OLD_HEAD, scenario.gateFor(head)),
        );
        return reply({
          pullRequests: [listedPullRequest("17", head, "OK"), ...ours, listedPullRequest("1", mainSha, "OK")],
        });
      },
      "api/qualitygates/project_status": async () => {
        const status = scenario.gateFor(await remoteHead());
        return reply({ projectStatus: { status, conditions: CONDITIONS[status] } });
      },
      "api/issues/search": async () => {
        const issues = scenario.issuesFor(await remoteHead());
        return reply({ paging: { pageIndex: 1, pageSize: 100, total: issues.length }, issues, components: [] });
      },
      "api/rules/show": (query: FakeSonarQuery, request: FakeSonarRequest) => {
        if (query.key !== "typescript:S1854") {
          return sonarError(404, `Cannot find rule ${query.key}`);
        }
        return reply({ rule: request.authorization === undefined ? ANONYMOUS_RULE : SIGNED_IN_RULE });
      },
      "api/measures/component": () =>
        scenario.measures
          ? reply({ component: { key: KEY, measures: [{ metric: "coverage", value: "91.0" }] } })
          : sonarError(404, "Component not found"),
    });
  });

  after(() => sonar.close());

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "afterlife-gate-"));
    ({ repo, remote } = await seedRepo(root));
    mainSha = (await git(repo, ["rev-parse", "main"])).trim();
    scenario = {
      gateFor: () => "OK",
      // By default the gate fails on new issues: a MAJOR one and a MINOR one.
      issuesFor: (sha) => (scenario.gateFor(sha) === "ERROR" ? ISSUES : []),
      analysed: true,
      measures: true,
    };
    sonar.requests.length = 0;
    logs = [];
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("merges when the quality gate is OK and the crash matrix is green", async () => {
    const { github, merges, mergeNotes } = fakeGitHub();
    const { runMatrix, runs } = matrix([[GREEN_ROW]]);
    const result = await gate(input(), options(runMatrix, github));

    assert.deepEqual(result, {
      status: "merged",
      round: 1,
      reason: GREEN,
      pr: PR,
      branch: BRANCH,
      rounds: 1,
      record: gateRecordPath(repo, NIGHT, PR),
      verdicts: [`green in round 1: ${GREEN}`],
      ci: "CI passed (test)",
    });
    assert.deepEqual(merges, [{ pr: PR, headSha: mainSha }]);
    assert.deepEqual(mergeNotes, [renderPassNote({ pr: PR, round: 1, headSha: mainSha, ci: "CI passed (test)", issues: [] })]);
    assert.equal(await remoteHead(), mainSha);
    assert.deepEqual(runs, [{ job: "legacy", branch: BRANCH, worktree: surgeryPaths(repo, NIGHT, "legacy").worktree }]);
    assert.equal(attempts(), 0);
    const record = readRecord();
    assert.equal(record.outcome?.status, "merged");
    assert.equal(record.rounds[0].verdict, "green");
    assert.equal(record.rounds[0].analysis?.status, "ANALYSED");
    assert.deepEqual(record.rounds[0].findings?.measures, { coverage: "91.0" });
    assert.deepEqual(record.rounds[0].findings?.rules, {});
    const gateReads = sonar.requests.filter((request) => request.path === "api/qualitygates/project_status");
    assert.deepEqual(gateReads.map((request) => request.query), [{ projectKey: KEY, pullRequest: String(PR) }]);
    assert.ok(sonar.requests.every((request) => request.method === "GET"));
    assert.ok(logs.every((entry) => entry.actor === "gatekeeper" && entry.pr === PR && entry.job === "legacy"));

    const again = await gate(input(), options(runMatrix, github));
    assert.deepEqual(again, result);
    assert.equal(merges.length, 1);
    assert.equal(runs.length, 1);
    assert.equal(events("outcome-reused").length, 1);
  });

  it("on ERROR sends a fix prompt to the Surgeon's Tirion session, then re-checks the new commit and merges it", async () => {
    const opened = new Map<string, number>();
    const pullRequests: PullRequests = {
      find: async (branch) => opened.get(branch),
      create: async (draft) => {
        opened.set(draft.branch, PR);
        return PR;
      },
    };
    const operation = await operate({ night: NIGHT, job: legacyJob(), repo }, { env: env(), pullRequests, log: () => undefined });
    assert.equal(operation.prNumber, PR);
    assert.equal(operation.sessionId, fakeSessionId(SESSION));
    const surgeryHead = await branchHead();
    scenario.gateFor = (sha) => (sha === surgeryHead ? "ERROR" : "OK");

    // Tirion's answer to the fix prompt: one more change on top of the Surgeon's fix.
    const surgeonFix = readFileSync(join(FIXTURES_DIR, "legacy-job.after.txt"), "utf8").replaceAll("\r\n", "\n");
    const fixed = `${surgeonFix}\n// Gatekeeper round 1: the assignment SonarQube flagged is gone.\n`;
    writeFileSync(join(root, "gate-before.txt"), surgeonFix);
    writeFileSync(join(root, "gate-after.txt"), fixed);
    const patch = join(root, "gate.patch.json");
    writeFileSync(patch, JSON.stringify({ files: [{ path: "shop/jobs/legacy/fulfil-order.ts", before: "gate-before.txt", after: "gate-after.txt" }] }));

    const { github, merges } = fakeGitHub();
    const { runMatrix, runs } = matrix([[GREEN_ROW]]);
    const result = await gate(
      { ...input(), sessionId: operation.sessionId },
      options(runMatrix, github, { TIRION_PASS_ENV: "FAKE_TIRION_COST_MICROS,FAKE_TIRION_PATCH", FAKE_TIRION_PATCH: patch }),
    );

    assert.equal(result.status, "merged");
    assert.equal(result.round, 2);
    assert.equal(result.rounds, 2);
    const head = await branchHead();
    assert.notEqual(head, surgeryHead);
    assert.equal(await remoteHead(), head);
    assert.deepEqual(merges, [{ pr: PR, headSha: head }]);
    assert.equal(runs.length, 2);
    // One conversation: the Surgeon's run, then the Gatekeeper's.
    assert.equal(attempts(), 2);
    assert.equal(await branchCommits(), 2);
    const worktree = surgeryPaths(repo, NIGHT, "legacy").worktree;
    assert.equal(readFileSync(join(worktree, JOB_FILE), "utf8"), fixed);
    const message = await git(repo, ["log", "-n", "1", "--format=%B", BRANCH]);
    assert.match(message, /^fix\(legacy\): Gatekeeper round 1 on pull request #101$/m);
    assert.match(message, new RegExp(`^Tirion session: ${fakeSessionId(SESSION)}$`, "m"));
    assert.match(message, /^Cost: \$0\.2500$/m);
    assert.match(message, /^Gatekeeper-Round: 2026-12-18-pr101-round1$/m);

    const record = readRecord();
    assert.equal(record.sessionId, operation.sessionId);
    assert.equal(record.sessionName, SESSION);
    const [first, second] = record.rounds;
    assert.equal(first.verdict, "red");
    assert.equal(first.headSha, surgeryHead);
    assert.equal(first.fix?.pushedSha, head);
    assert.equal(first.fix?.attempts, 1);
    assert.equal(second.verdict, "green");
    assert.equal(second.headSha, head);

    const promptFile = first.fix?.promptFile ?? "";
    const prompt = readFileSync(promptFile, "utf8");
    assert.match(prompt, /^# Gatekeeper round 1 of 3: pull request #101 \(`legacy`\)$/m);
    assert.match(prompt, /^\| `new_coverage` \| 62\.5 \| at least 80 \|$/m);
    assert.match(
      prompt,
      /^\| `typescript:S1854` \| MAJOR \| `shop\/jobs\/legacy\/fulfil-order\.ts:12` \| Remove this useless assignment to variable "charge"\. \|$/m,
    );
    // Read anonymously, as the public project is: no rationale, so the name, type, severity, message and page stand in.
    assert.match(
      prompt,
      /^- `typescript:S1854`: Unused assignments should be removed \(code smell, MAJOR\)\. SonarQube sent no rationale for this rule\. On this pull request it says: "Remove this useless assignment to variable "charge"\." Rule page: https:\/\/rules\.sonarsource\.com\/typescript\/RSPEC-1854\/$/m,
    );
    assert.match(
      prompt,
      /^- `typescript:S9999`: SonarQube sent no rationale for this rule\. On this pull request it says: "A rule the fake does not know\." Rule page: https:\/\/rules\.sonarsource\.com\/typescript\/RSPEC-9999\/$/m,
    );
    assert.ok(sonar.requests.every((request) => request.authorization === undefined));
    assert.match(prompt, /^Every cell of the crash matrix is green\.$/m);
    assert.equal(events("rule-unavailable").length, 1);

    // Tirion got the prompt through the Surgeon's profile, under the Surgeon's session name.
    const sessions = await new FileSubagentSessionStore(surgeryPaths(repo, NIGHT, "legacy").subagentStore).list();
    assert.equal(sessions.length, 2);
    const promptRun = sessions.find((session) => (session.result?.args ?? []).includes(`@${promptFile}`));
    assert.ok(promptRun);
    assert.equal(promptRun.profileId, "tirion-surgeon");
    assert.deepEqual(promptRun.result?.args.slice(-3), ["--session-id", SESSION, "--resume-existing"]);
  });

  it("stops after three red rounds and reports the pull request as needing a human", async () => {
    scenario.gateFor = () => "ERROR";
    scenario.measures = false;
    const { github, merges, labelled } = fakeGitHub();
    const { runMatrix, runs } = matrix([[GREEN_ROW]]);
    // With a token, as for a private project, SonarQube sends the rule's description.
    const result = await gate(input(), options(runMatrix, github, { SONAR_TOKEN: "t0ken" }));

    assert.equal(result.status, "needs-human");
    assert.equal(result.round, MAX_ROUNDS);
    assert.equal(result.rounds, MAX_ROUNDS);
    assert.equal(
      result.reason,
      "still red after 3 rounds: CI passed (test), quality gate ERROR (1 failing condition), crash matrix green, 1 blocking new issue",
    );
    assert.deepEqual(merges, []);
    assert.deepEqual(labelled, []);
    assert.equal(runs.length, 3);
    // Round 1 applied the fix, round 2 found nothing more to change, round 3 only checked.
    assert.equal(attempts(), 2);
    assert.equal(await branchCommits(), 1);
    const record = readRecord();
    assert.equal(record.rounds.length, 3);
    assert.equal(typeof record.rounds[0].fix?.commit, "string");
    assert.equal(record.rounds[1].fix?.commit, null);
    assert.equal(record.rounds[2].fix, undefined);
    assert.deepEqual(record.rounds[0].findings?.measures, {});
    assert.equal(events("no-changes").length, 1);
    assert.equal(events("fix-push-reused").length, 1);
    assert.equal(events("measures-unavailable").length, 3);
    assert.deepEqual(record.outcome, { status: "needs-human", round: 3, reason: result.reason });
    const prompt = readFileSync(record.rounds[0].fix?.promptFile ?? "", "utf8");
    assert.match(
      prompt,
      /^- `typescript:S1854`: Unused assignments should be removed \(code smell, MAJOR\)\. A dead store wastes work\. Rule page: https:\/\/rules\.sonarsource\.com\/typescript\/RSPEC-1854\/$/m,
    );
    assert.ok(sonar.requests.length > 0);
    assert.ok(sonar.requests.every((request) => request.authorization === "Bearer t0ken"));

    const again = await gate(input(), options(runMatrix, github));
    assert.deepEqual(again, result);
    assert.equal(runs.length, 3);
    assert.equal(attempts(), 2);
  });

  it("a restart resumes at round two", async () => {
    scenario.gateFor = (sha) => (sha === mainSha ? "ERROR" : "OK");
    const { github, merges } = fakeGitHub();
    const killed = matrix([[GREEN_ROW], new Error("crew killed during the matrix re-run")]);
    await assert.rejects(gate(input(), options(killed.runMatrix, github)), /crew killed/);
    const fixedHead = await branchHead();
    const crashed = readRecord();
    assert.equal(crashed.outcome, undefined);
    assert.equal(crashed.rounds.length, 2);
    assert.equal(crashed.rounds[0].fix?.pushedSha, fixedHead);
    assert.equal(crashed.rounds[1].headSha, fixedHead);
    assert.equal(crashed.rounds[1].verdict, undefined);

    const restarted = matrix([[GREEN_ROW]]);
    const result = await gate(input(), options(restarted.runMatrix, github));
    assert.equal(result.status, "merged");
    assert.equal(result.round, 2);
    assert.equal(result.rounds, 2);
    assert.deepEqual(merges, [{ pr: PR, headSha: fixedHead }]);
    assert.deepEqual(
      events("round-resumed").map((entry) => entry.round),
      [2],
    );
    assert.equal(restarted.runs.length, 1);
    assert.equal(attempts(), 1);
    assert.equal(await branchCommits(), 1);
    assert.equal(readRecord().rounds[1].verdict, "green");
  });

  it("a restart after an unrecorded commit and push reuses Tirion's result, the commit and the push", async () => {
    scenario.gateFor = (sha) => (sha === mainSha ? "ERROR" : "OK");
    const { github, merges } = fakeGitHub();
    const killed = matrix([[GREEN_ROW], new Error("crew killed")]);
    await assert.rejects(gate(input(), options(killed.runMatrix, github)), /crew killed/);
    // Rewind the record to the moment Tirion's result was saved: the commit and the push happened, unrecorded.
    const record = readRecord();
    const first = record.rounds[0];
    assert.ok(first.fix);
    delete first.fix.commit;
    delete first.fix.pushedSha;
    record.rounds = [first];
    writeFileSync(gateRecordPath(repo, NIGHT, PR), JSON.stringify(record));
    logs = [];

    const restarted = matrix([[GREEN_ROW]]);
    const result = await gate(input(), options(restarted.runMatrix, github));
    assert.equal(result.status, "merged");
    assert.equal(result.round, 2);
    assert.deepEqual(
      ["round-resumed", "findings-reused", "tirion-result-reused", "commit-reused", "fix-push-reused"].map(
        (name) => events(name).length,
      ),
      [1, 1, 1, 1, 1],
    );
    assert.equal(restarted.runs.length, 1);
    assert.equal(attempts(), 1);
    assert.equal(await branchCommits(), 1);
    assert.deepEqual(merges, [{ pr: PR, headSha: await branchHead() }]);
  });

  it("turns red crash-matrix cells into a fix prompt even when the quality gate passes", async () => {
    const { github, merges } = fakeGitHub();
    const { runMatrix, runs } = matrix([[RED_ROW, GREEN_ROW], [GREEN_ROW]]);
    const result = await gate(input(), options(runMatrix, github, { TIRION_EXTRA_ARGS: '["--deny-tool","shell"]' }));
    assert.equal(result.status, "merged");
    assert.equal(result.round, 2);
    assert.equal(runs.length, 2);
    assert.equal(merges.length, 1);
    assert.equal(attempts(), 1);
    const first = readRecord().rounds[0];
    assert.deepEqual(first.findings?.redCells, [RED_ROW]);
    assert.deepEqual(first.findings?.rules, {});
    const prompt = readFileSync(first.fix?.promptFile ?? "", "utf8");
    assert.match(prompt, /, and it cannot merge yet: 1 red crash-matrix cell\. Fix every finding below in this worktree\.$/m);
    assert.match(prompt, /^\| `after-charge-before-ack` \| `charge-at-most-once` \| ord_1 has 2 successful charges \(\$49\.99 extra\) \|$/m);
    assert.match(prompt, /^- Your shell tool is turned off/m);
  });

  it("labels the pull request ready-for-human instead of merging when AFTERLIFE_MERGE=human", async () => {
    const unlabelled = fakeGitHub();
    const { runMatrix } = matrix([[GREEN_ROW]]);
    const result = await gate(input(), options(runMatrix, unlabelled.github, { AFTERLIFE_MERGE: " Human " }));
    assert.equal(result.status, "ready-for-human");
    assert.match(result.reason, /AFTERLIFE_MERGE=human leaves the merge to a person/);
    assert.deepEqual(unlabelled.labelled, [{ pr: PR, label: READY_LABEL }]);
    assert.deepEqual(unlabelled.merges, []);
    assert.deepEqual(unlabelled.comments, [
      { pr: PR, body: noteComment({ pr: PR, round: 1, headSha: mainSha, ci: "CI passed (test)", issues: [] }) },
    ]);
    assert.match(unlabelled.comments[0].body, /CI passed \(test\), SonarQube Cloud's quality gate is OK/);

    const labelled = fakeGitHub("OPEN", ["Ready-For-Human"]);
    const second = await gate(input(102), options(runMatrix, labelled.github, { AFTERLIFE_MERGE: "human" }));
    assert.equal(second.status, "ready-for-human");
    assert.deepEqual(labelled.labelled, []);
    assert.deepEqual(labelled.merges, []);
    assert.equal(labelled.comments.length, 1);
  });

  it("with AFTERLIFE_MERGE=human, a restart after the note was left comments only once", async () => {
    scenario.issuesFor = () => MINOR_ISSUES;
    const fake = fakeGitHub();
    fake.crashOnNextLabel();
    const { runMatrix, runs } = matrix([[GREEN_ROW]]);
    const human = { AFTERLIFE_MERGE: "human" };
    await assert.rejects(gate(input(), options(runMatrix, fake.github, human)), /crew killed right before the label/);
    assert.equal(fake.comments.length, 1);
    assert.match(fake.comments[0].body, new RegExp(`^<!-- afterlife-gatekeeper-note ${mainSha} -->$`, "m"));
    assert.match(fake.comments[0].body, /^SonarQube reports 3 new issues that don't block the merge\./m);
    assert.equal(readRecord().outcome, undefined);

    const result = await gate(input(), options(runMatrix, fake.github, human));
    assert.equal(result.status, "ready-for-human");
    assert.equal(fake.comments.length, 1);
    assert.deepEqual(fake.labelled, [{ pr: PR, label: READY_LABEL }]);
    assert.deepEqual(fake.merges, []);
    assert.equal(events("noted").length, 1);
    assert.equal(events("note-reused").length, 1);
    assert.equal(events("findings-reused").length, 1);
    assert.equal(runs.length, 1);
  });

  it("on a passing gate, a new MAJOR issue blocks the merge: it sends a fix prompt, then merges the fix", async () => {
    scenario.issuesFor = (sha) => (sha === mainSha ? [MAJOR_ISSUE] : []);
    const { github, merges } = fakeGitHub();
    const { runMatrix, runs } = matrix([[GREEN_ROW]]);
    const result = await gate(input(), options(runMatrix, github));

    assert.equal(result.status, "merged");
    assert.equal(result.round, 2);
    assert.equal(runs.length, 2);
    assert.equal(attempts(), 1);
    const head = await branchHead();
    assert.notEqual(head, mainSha);
    assert.deepEqual(merges, [{ pr: PR, headSha: head }]);
    const [first, second] = readRecord().rounds;
    assert.equal(first.findings?.qualityGate.status, "OK");
    assert.deepEqual(first.findings?.redCells, []);
    assert.equal(first.verdict, "red");
    assert.equal(second.verdict, "green");
    const prompt = readFileSync(first.fix?.promptFile ?? "", "utf8");
    assert.match(prompt, /, and it cannot merge yet: 1 blocking new issue \(highest severity MAJOR\)\. Fix every finding below in this worktree\.$/m);
    assert.match(prompt, /^\| `typescript:S8786` \| MAJOR \| `crew\/gatekeeper\/sonar\.ts:370` \| Simplify this regular expression/m);
    assert.match(prompt, /^Blocking: 1 of 1\./m);
    assert.match(prompt, /Rule page: https:\/\/rules\.sonarsource\.com\/typescript\/RSPEC-8786\/$/m);
  });

  it("merges a passing gate whose new issues are only MINOR, INFO or LOW, and lists them in the merge note", async () => {
    scenario.issuesFor = () => MINOR_ISSUES;
    const { github, merges, mergeNotes } = fakeGitHub();
    const { runMatrix } = matrix([[GREEN_ROW]]);
    const result = await gate(input(), options(runMatrix, github));

    assert.equal(result.status, "merged");
    assert.equal(result.round, 1);
    assert.equal(result.reason, GREEN);
    assert.deepEqual(merges, [{ pr: PR, headSha: mainSha }]);
    assert.equal(attempts(), 0);
    const record = readRecord();
    assert.equal(record.rounds[0].verdict, "green");
    assert.equal(record.rounds[0].findings?.issues.length, 3);
    assert.equal(mergeNotes.length, 1);
    const note = mergeNotes[0];
    assert.doesNotMatch(note, /afterlife-gatekeeper-note/);
    assert.match(note, /^SonarQube reports 3 new issues that don't block the merge\./m);
    assert.match(note, /^\| `typescript:S1135` \| INFO \| `shop\/jobs\/legacy\/fulfil-order\.ts:2` \| Complete the task/m);
    assert.match(note, /^\| `typescript:S1192` \| MINOR \| `shop\/jobs\/legacy\/fulfil-order\.ts:8` \|/m);
    assert.match(note, /^\| `typescript:S7764` \| LOW \| `shop\/jobs\/legacy\/fulfil-order\.ts:20` \|/m);
    assert.equal(events("merged")[0].nonBlockingIssues, 3);
  });

  it("leaves a merged pull request alone and hands a closed one to a human", async () => {
    const { runMatrix } = matrix([[GREEN_ROW]]);
    const merged = fakeGitHub("MERGED");
    const result = await gate(input(), options(runMatrix, merged.github));
    assert.deepEqual([result.status, result.reason], ["merged", "the pull request was already merged"]);
    assert.deepEqual(merged.merges, []);

    const closed = fakeGitHub("CLOSED");
    const second = await gate(input(102), options(runMatrix, closed.github));
    assert.deepEqual([second.status, second.reason], ["needs-human", "the pull request was closed without merging"]);
    assert.deepEqual(closed.merges, []);
  });

  it("hands the pull request to a human when SonarQube gives no verdict", async () => {
    scenario.analysed = false;
    const clock = fakeClock();
    const { github, merges } = fakeGitHub();
    const { runMatrix, runs } = matrix([[GREEN_ROW]]);
    const timing = { sleep: clock.sleep, now: clock.now };
    const result = await gate(input(), options(runMatrix, github, { SONAR_WAIT_TIMEOUT_SECONDS: "30" }, timing));
    assert.equal(result.status, "needs-human");
    // Pull request 17 was analysed at this very commit, but only #101's own entry counts.
    assert.equal(
      result.reason,
      `SonarQube reported no analysis of ${mainSha} within 30 s (pull request #101 was last analysed at ${OLD_HEAD}, not ${mainSha})`,
    );
    assert.deepEqual(clock.sleeps, [5_000, 10_000, 15_000]);
    assert.equal(readRecord().rounds[0].analysis?.status, "NONE");

    scenario.analysed = true;
    scenario.gateFor = () => "NONE";
    const second = await gate(input(102), options(runMatrix, github, {}, timing));
    assert.equal(second.status, "needs-human");
    assert.equal(second.reason, "SonarQube reported no quality gate status for the pull request");
    assert.equal(readRecord(102).rounds[0].verdict, "no-verdict");
    assert.equal(runs.length, 0);
    assert.deepEqual(merges, []);
    assert.equal(attempts(), 0);
  });

  it("a failed CI check makes the round red, with its failing test lines in the fix prompt, and nothing merges until CI passes", async () => {
    const { ci, looked } = fakeCi((sha) => (sha === mainSha ? "FAILURE" : "SUCCESS"));
    const { github, merges } = fakeGitHub();
    const { runMatrix } = matrix([[GREEN_ROW]]);
    const result = await gate(input(), options(runMatrix, github, {}, { ci }));

    const head = await branchHead();
    assert.notEqual(head, mainSha);
    assert.equal(result.status, "merged");
    assert.equal(result.round, 2);
    assert.deepEqual(merges, [{ pr: PR, headSha: head }]);
    assert.deepEqual(looked, [mainSha, head]);
    const red = "CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues";
    assert.deepEqual(result.verdicts, [`red in round 1: ${red}`, `green in round 2: ${GREEN}`]);
    assert.equal(result.ci, "CI passed (test)");
    const [first] = readRecord().rounds;
    assert.equal(first.verdict, "red");
    assert.equal(first.findings?.ci?.status, "failed");
    const prompt = readFileSync(first.fix?.promptFile ?? "", "utf8");
    assert.match(prompt, /, and it cannot merge yet: 1 failing CI check\. Fix every finding below in this worktree\.$/m);
    assert.match(prompt, /^## CI: failed$/m);
    assert.ok(prompt.includes(`### \`test\`: 1 failing test\n\nDetails: ${TEST_LINK}\n`), prompt);
    assert.ok(
      prompt.includes(`\n\u2716 ${FAILING_TEST} (5123.4ms)\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:\n`),
      prompt,
    );
    assert.doesNotMatch(prompt, /2026-12-19T03:41/);
  });

  it("auto-merge refuses a pull request whose CI fails: three red rounds, then a human", async () => {
    const { ci } = fakeCi(() => "FAILURE");
    const { github, merges, labelled } = fakeGitHub();
    const { runMatrix } = matrix([[GREEN_ROW]]);
    const result = await gate(input(), options(runMatrix, github, { AFTERLIFE_MERGE: "auto" }, { ci }));
    assert.equal(result.status, "needs-human");
    assert.equal(result.round, MAX_ROUNDS);
    assert.equal(
      result.reason,
      "still red after 3 rounds: CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues",
    );
    assert.equal(result.ci, "CI failed (test: 1 failing test)");
    assert.deepEqual(merges, []);
    assert.deepEqual(labelled, []);
  });

  it("a check still running when the wait runs out makes the round red: CI did not finish", async () => {
    const clock = fakeClock();
    const { ci } = fakeCi(() => "IN_PROGRESS");
    const { github, merges } = fakeGitHub();
    const { runMatrix } = matrix([[GREEN_ROW]]);
    const timing = { ci, sleep: clock.sleep, now: clock.now };
    const result = await gate(input(), options(runMatrix, github, { CI_WAIT_TIMEOUT_SECONDS: "60" }, timing));
    assert.equal(result.status, "needs-human");
    assert.deepEqual(merges, []);
    assert.equal(result.ci, "CI did not finish within 1 minute (test: in progress)");
    assert.deepEqual(clock.sleeps.slice(0, 3), [10_000, 20_000, 30_000]);
    const [first] = readRecord().rounds;
    assert.equal(first.verdict, "red");
    const prompt = readFileSync(first.fix?.promptFile ?? "", "utf8");
    assert.match(prompt, /cannot merge yet: CI that did not finish in time\./);
    assert.match(prompt, /^### `test`: still running$/m);
  });

  it("checks an existing pull request once: red on a failed CI check, with the fix prompt it would send, acting on nothing", async () => {
    // The pull request's branch is on the remote only, as for a pull request opened on another night.
    await git(repo, ["push", "--quiet", "origin", `main:refs/heads/${BRANCH}`]);
    const { ci } = fakeCi(() => "FAILURE");
    const { github, merges, comments, labelled } = fakeGitHub();
    const { runMatrix, runs } = matrix([[GREEN_ROW]]);
    const check = await checkPullRequest(input(), options(runMatrix, github, {}, { ci }));
    const worktree = surgeryPaths(repo, NIGHT, "legacy").worktree;
    assert.equal(check.verdict, "red");
    assert.equal(check.headSha, mainSha);
    assert.equal(
      check.summary,
      "pull request #101 red: CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues",
    );
    assert.equal(check.promptFile, checkPromptPath(worktree, PR));
    const prompt = readFileSync(check.promptFile ?? "", "utf8");
    assert.match(prompt, /^# Gatekeeper round 1 of 3: pull request #101/m);
    assert.ok(prompt.includes(`\u2716 ${FAILING_TEST} (5123.4ms)`), prompt);
    assert.equal(runs.length, 1);
    assert.deepEqual([merges, comments, labelled], [[], [], []]);
    assert.equal(attempts(), 0);
    assert.equal(existsSync(gateRecordPath(repo, NIGHT, PR)), false);
    assert.equal(await remoteHead(), mainSha);

    const green = await checkPullRequest(input(), options(runMatrix, github, {}, { ci: fakeCi().ci }));
    assert.equal(green.verdict, "green");
    assert.equal(green.promptFile, null);

    const moved = fakeCi(
      () => "SUCCESS",
      () => OLD_HEAD,
    );
    await assert.rejects(
      checkPullRequest(input(), options(runMatrix, github, {}, { ci: moved.ci })),
      /pull request #101's head is 0123456789abcdef/,
    );
  });

  it("stops before acting on invalid input or settings", async () => {
    const { github } = fakeGitHub();
    const { runMatrix, runs } = matrix([[GREEN_ROW]]);
    const plain = options(runMatrix, github);
    await assert.rejects(gate({ ...input(), night: "18-12-2026" }, plain), /YYYY-MM-DD/);
    await assert.rejects(gate({ ...input(), pr: 0 }, plain), /pr must be a positive whole number/);
    await assert.rejects(gate({ ...input(), pr: 1.5 }, plain), /pr must be a positive whole number/);
    await assert.rejects(gate({ ...input(), job: { ...legacyJob(), id: "../x" } }, plain), /job id/);
    await assert.rejects(gate({ ...input(), sessionId: "--resume" }, plain), /sessionId must be a Tirion session name or id/);
    await assert.rejects(gate(input(), options(runMatrix, github, { AFTERLIFE_MERGE: "yes" })), /AFTERLIFE_MERGE must be "auto" or "human"/);
    await assert.rejects(gate(input(), options(runMatrix, github, { TIRION_EXTRA_ARGS: "--deny-tool shell" })), /TIRION_EXTRA_ARGS/);
    await assert.rejects(gate(input(), options(runMatrix, github, { SONAR_HOST: "nope" })), /SONAR_HOST/);
    await assert.rejects(gate(input(), options(runMatrix, github, { SONAR_POLL_SECONDS: "0" })), /SONAR_POLL_SECONDS/);
    await assert.rejects(gate(input(), options(runMatrix, github, { CI_WAIT_TIMEOUT_SECONDS: "0" })), /CI_WAIT_TIMEOUT_SECONDS/);
    assert.equal(existsSync(gateRecordPath(repo, NIGHT, PR)), false);
    assert.equal(existsSync(surgeryPaths(repo, NIGHT, "legacy").worktree), false);
    assert.equal(runs.length, 0);
  });
});

describe("gate helpers", () => {
  const tirion = { sessionId: undefined, finalText: "", outcome: { status: "completed" }, costUsd: 0.5 };

  const CI_PASSED: CiReport = { status: "passed", headSha: "h", checks: [], blocking: [], summary: "CI passed (test)" };
  const CI_FAILED: CiReport = { ...CI_PASSED, status: "failed", summary: "CI failed (test: 1 failing test)" };

  function findings(status: QualityGateStatus, redCells: MatrixRow[] = []): RoundFindings {
    return { qualityGate: { status, conditions: [] }, issues: [], rules: {}, redCells, measures: {}, ci: CI_PASSED };
  }

  it("is red when a CI check did not pass, or CI was not read", () => {
    assert.equal(verdictOf({ ...findings("OK"), ci: CI_FAILED }), "red");
    assert.equal(verdictOf({ ...findings("OK"), ci: { ...CI_PASSED, status: "unfinished" } }), "red");
    assert.equal(verdictOf({ ...findings("OK"), ci: undefined }), "red");
    assert.equal(verdictOf({ ...findings("NONE"), ci: CI_FAILED }), "no-verdict");
    assert.equal(
      roundVerdict({ round: 1, verdict: "red", findings: { ...findings("OK"), ci: CI_FAILED } }),
      "red in round 1: CI failed (test: 1 failing test), quality gate OK, crash matrix green, no blocking new issues",
    );
    assert.equal(
      roundVerdict({ round: 2, verdict: "red", findings: { ...findings("OK"), ci: undefined } }),
      "red in round 2: CI not read, quality gate OK, crash matrix green, no blocking new issues",
    );
    assert.equal(roundVerdict({ round: 3 }), "not checked in round 3: SonarQube reported no quality gate status for the pull request");
    assert.equal(
      roundVerdict({ round: 1, verdict: "no-verdict", analysis: { status: "NONE", polls: 2, reason: "no analysis" } }),
      "no verdict in round 1: no analysis",
    );
    assert.equal(verdictWords("green"), "green");
  });

  it("reads AFTERLIFE_MERGE", () => {
    assert.equal(mergeModeOf({}), "auto");
    assert.equal(mergeModeOf({ AFTERLIFE_MERGE: " " }), "auto");
    assert.equal(mergeModeOf({ AFTERLIFE_MERGE: "AUTO" }), "auto");
    assert.equal(mergeModeOf({ AFTERLIFE_MERGE: "human" }), "human");
    assert.throws(() => mergeModeOf({ AFTERLIFE_MERGE: "never" }), RangeError);
  });

  function newIssue(severity: string, impactSeverities: readonly string[] = []): SonarIssue {
    return {
      key: `${severity}-${impactSeverities.join("-")}`,
      rule: "typescript:S1192",
      severity,
      impacts: impactSeverities.map((impact) => ({ softwareQuality: "RELIABILITY", severity: impact })),
      file: "shop/a.ts",
      line: 1,
      message: "m",
    };
  }

  it("is green only when the gate is OK, no cell is red and no new issue blocks", () => {
    assert.equal(verdictOf(findings("OK")), "green");
    assert.equal(verdictOf(findings("OK", [RED_ROW])), "red");
    assert.equal(verdictOf(findings("ERROR")), "red");
    assert.equal(verdictOf(findings("NONE", [RED_ROW])), "no-verdict");
    assert.equal(verdictOf({ ...findings("OK"), issues: [newIssue("MAJOR")] }), "red");
    assert.equal(verdictOf({ ...findings("OK"), issues: [newIssue("MINOR", ["MEDIUM"])] }), "red");
    assert.equal(verdictOf({ ...findings("OK"), issues: [newIssue("MINOR"), newIssue("INFO", ["LOW"])] }), "green");
    assert.equal(verdictOf({ ...findings("NONE"), issues: [newIssue("BLOCKER")] }), "no-verdict");
  });

  it("names a round's commit and explains what stayed red", () => {
    assert.equal(roundTrailerValue(NIGHT, 7, 2), "2026-12-18-pr7-round2");
    const message = fixCommitMessage({ job: legacyJob(), pr: 7, round: 2, sessionId: SESSION, trailer: "t", tirion });
    assert.equal(
      message,
      [
        "fix(legacy): Gatekeeper round 2 on pull request #7",
        "",
        "Job: legacy",
        `Tirion session: ${SESSION}`,
        "Cost: $0.5000",
        "Outcome: completed",
        "",
        "Gatekeeper-Round: t",
        "",
      ].join("\n"),
    );
    const red = {
      ...findings("ERROR", [RED_ROW, RED_ROW]),
      qualityGate: { status: "ERROR" as const, conditions: [{ metric: "m", status: "ERROR", comparator: "LT", threshold: "1", actual: "0" }] },
    };
    assert.equal(
      stillRedReason(red, 3),
      "still red after 3 rounds: CI passed (test), quality gate ERROR (1 failing condition), crash matrix red (2 red cells), no blocking new issues",
    );
    const blocked = { ...findings("OK"), issues: [newIssue("MAJOR"), newIssue("MINOR"), newIssue("INFO", ["HIGH"])] };
    assert.equal(stillRedReason(blocked, 3), "still red after 3 rounds: CI passed (test), quality gate OK, crash matrix green, 2 blocking new issues");
    assert.ok(gateRecordPath("repo", NIGHT, 7).endsWith(join(".afterlife", "gate", "2026-12-18-7.json")));
  });

  it("maps the id Tirion reported back to the Surgeon's session name", () => {
    const dir = mkdtempSync(join(tmpdir(), "afterlife-gate-session-"));
    try {
      const state = join(dir, "state.json");
      assert.equal(resumableSessionName(state, "sess_1"), "sess_1");
      writeFileSync(state, JSON.stringify({ sessionName: SESSION, tirion: { sessionId: "sess_1" } }));
      assert.equal(resumableSessionName(state, "sess_1"), SESSION);
      assert.equal(resumableSessionName(state, SESSION), SESSION);
      assert.equal(resumableSessionName(state, "sess_2"), "sess_2");
      writeFileSync(state, JSON.stringify({ sessionName: SESSION }));
      assert.equal(resumableSessionName(state, "sess_1"), "sess_1");
      writeFileSync(state, "{ not json");
      assert.equal(resumableSessionName(state, "sess_1"), "sess_1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
