import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSubagentSessionStore, type SubagentRunResult, type SubagentSessionRecord } from "@future-agi/omega-core";
import { execCommand, mustSucceed } from "./exec.ts";
import { fakeAttempts, fakeSessionId, FIXTURES_DIR } from "./fake-tirion.ts";
import type { PullRequestDraft, PullRequests } from "./github.ts";
import { interpretRun, operate, surgeryPaths } from "./operate.ts";
import type { LogEntry } from "./support.ts";
import type { SurgeonJob } from "./task-file.ts";

const NIGHT = "2026-12-18";
const SESSION = `surgeon-${NIGHT}-legacy`;
const BRANCH = `night/${NIGHT}/legacy`;
const JOB_FILE = join("shop", "jobs", "legacy", "fulfil-order.ts");

function git(cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(execCommand, "git", args, { cwd });
}

/** A repo with the legacy job on `main`, pushed to a bare remote. Like the real repo, its `.gitignore` lists `.afterlife/` unless told not to. */
async function seedRepo(root: string, ignoreCrewState = true): Promise<{ repo: string; remote: string }> {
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
  if (ignoreCrewState) {
    writeFileSync(join(repo, ".gitignore"), ".afterlife/\n");
  }
  await git(repo, ["add", "-A"]);
  await git(repo, ["commit", "--quiet", "-m", "seed"]);
  await git(repo, ["remote", "add", "origin", remote]);
  await git(repo, ["push", "--quiet", "origin", "main"]);
  return { repo, remote };
}

function legacyJob(): SurgeonJob {
  return JSON.parse(readFileSync(join(FIXTURES_DIR, "legacy-job.json"), "utf8")) as SurgeonJob;
}

/** The subagent sessions a surgery saved, read through Omega's store: the file itself is encrypted. */
function storedSessions(repo: string): Promise<readonly SubagentSessionRecord[]> {
  return new FileSubagentSessionStore(surgeryPaths(repo, NIGHT, "legacy").subagentStore).list();
}

/** Pull requests kept in memory. With `crashAfterCreate`, the first create opens the PR and then "kills the crew". */
function fakePullRequests(crashAfterCreate = false): { prs: PullRequests; drafts: PullRequestDraft[] } {
  const opened = new Map<string, number>();
  const drafts: PullRequestDraft[] = [];
  let crash = crashAfterCreate;
  const prs: PullRequests = {
    find: async (branch) => opened.get(branch),
    create: async (draft) => {
      drafts.push(draft);
      const number = 100 + drafts.length;
      opened.set(draft.branch, number);
      if (crash) {
        crash = false;
        throw new Error("crew killed right after gh pr create");
      }
      return number;
    },
  };
  return { prs, drafts };
}

describe("operate", () => {
  let root: string;
  let repo: string;
  let remote: string;
  let logs: LogEntry[];

  function env(extra: Record<string, string> = {}): Record<string, string> {
    return {
      TIRION_BIN: join(import.meta.dirname, "fake-tirion.ts"),
      TIRION_HOME: join(root, "tirion-home"),
      TIRION_PASS_ENV: "FAKE_TIRION_FAIL_TIMES,FAKE_TIRION_COST_MICROS",
      FAKE_TIRION_COST_MICROS: "250000",
      TIRION_TIMEOUT_SECONDS: "60",
      ...extra,
    };
  }

  function events(name: string): LogEntry[] {
    return logs.filter((entry) => entry.event === name);
  }

  async function surgeryCommits(): Promise<number> {
    return Number((await git(repo, ["rev-list", "--count", `main..${BRANCH}`])).trim());
  }

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "afterlife-surgeon-"));
    ({ repo, remote } = await seedRepo(root));
    logs = [];
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it("runs a full operation: worktree, task file, Tirion, commit, push, pull request", async () => {
    const { prs, drafts } = fakePullRequests();
    const log = (entry: LogEntry): void => {
      logs.push(entry);
    };
    const result = await operate({ night: NIGHT, job: legacyJob(), repo }, { env: env(), pullRequests: prs, log });

    assert.deepEqual(result, {
      branch: BRANCH,
      prNumber: 101,
      sessionId: fakeSessionId(SESSION),
      outcome: { status: "completed" },
      costUsd: 0.25,
    });
    const paths = surgeryPaths(repo, NIGHT, "legacy");
    assert.equal(
      readFileSync(join(paths.worktree, JOB_FILE), "utf8"),
      readFileSync(join(FIXTURES_DIR, "legacy-job.after.txt"), "utf8"),
    );
    const taskFile = readFileSync(paths.taskFile, "utf8");
    assert.match(taskFile, /^# Surgery on `legacy`/);
    assert.match(taskFile, /^Run `npm test` and the crash matrix for this job/m);
    const message = await git(repo, ["log", "-n", "1", "--format=%B", BRANCH]);
    assert.match(message, /Job: legacy/);
    assert.match(message, new RegExp(`Tirion session: ${fakeSessionId(SESSION)}`));
    assert.match(message, /Cost: \$0\.2500/);
    assert.match(message, new RegExp(`Surgeon-Session: ${SESSION}`));
    const files = await git(repo, ["show", "--name-only", "--format=", BRANCH]);
    assert.deepEqual(files.trim().split("\n"), ["shop/jobs/legacy/fulfil-order.ts"]);
    const head = (await git(repo, ["rev-parse", BRANCH])).trim();
    assert.match(await git(repo, ["ls-remote", "--heads", remote, BRANCH]), new RegExp(head));
    assert.equal(drafts.length, 1);
    assert.equal(drafts[0].branch, BRANCH);
    assert.match(drafts[0].body, /`charge-at-most-once`, `no-lost-orders`/);
    assert.equal(fakeAttempts(env().TIRION_HOME, SESSION), 1);
    const sessions = await storedSessions(repo);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].status, "succeeded");
    assert.equal(sessions[0].profileId, "tirion-surgeon");
    assert.equal(sessions[0].result?.exitCode, 0);
    assert.ok(logs.every((entry) => entry.actor === "surgeon" && entry.job === "legacy"));

    const again = await operate({ night: NIGHT, job: legacyJob(), repo }, { env: env(), pullRequests: prs, log });
    assert.deepEqual(again, result);
    assert.equal(drafts.length, 1);
    assert.equal(await surgeryCommits(), 1);
    assert.equal(fakeAttempts(env().TIRION_HOME, SESSION), 1);
    assert.equal(events("pr-reused").length, 1);
    assert.equal(events("push-reused").length, 1);
  });

  it("never commits the crew's state when .gitignore does not list .afterlife/", async () => {
    const plain = join(root, "plain");
    mkdirSync(plain);
    const seeded = await seedRepo(plain, false);
    const { prs } = fakePullRequests();
    const result = await operate(
      { night: NIGHT, job: legacyJob(), repo: seeded.repo },
      { env: env(), pullRequests: prs, log: () => undefined },
    );
    assert.equal(result.prNumber, 101);
    const files = await git(seeded.repo, ["show", "--name-only", "--format=", BRANCH]);
    assert.deepEqual(files.trim().split("\n"), ["shop/jobs/legacy/fulfil-order.ts"]);
    assert.equal(existsSync(surgeryPaths(seeded.repo, NIGHT, "legacy").taskFile), true);
  });

  it("passes TIRION_EXTRA_ARGS to Tirion and leaves the checks to the Gatekeeper when the shell is denied", async () => {
    const { prs } = fakePullRequests();
    const result = await operate(
      { night: NIGHT, job: legacyJob(), repo },
      { env: env({ TIRION_EXTRA_ARGS: '["--deny-tool","shell"]' }), pullRequests: prs, log: () => undefined },
    );
    assert.equal(result.prNumber, 101);
    const paths = surgeryPaths(repo, NIGHT, "legacy");
    const taskFile = readFileSync(paths.taskFile, "utf8");
    assert.match(taskFile, /the Gatekeeper runs both on this branch/);
    assert.doesNotMatch(taskFile, /^Run `npm test`/m);
    const sessions = await storedSessions(repo);
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0].status, "succeeded");
    assert.deepEqual(sessions[0].result?.args.slice(-3), ["--resume-existing", "--deny-tool", "shell"]);
  });

  it("stops before acting when TIRION_EXTRA_ARGS is invalid", async () => {
    const { prs, drafts } = fakePullRequests();
    await assert.rejects(
      operate(
        { night: NIGHT, job: legacyJob(), repo },
        { env: env({ TIRION_EXTRA_ARGS: "--deny-tool shell" }), pullRequests: prs, log: () => undefined },
      ),
      /TIRION_EXTRA_ARGS must be a JSON array of non-empty strings/,
    );
    const paths = surgeryPaths(repo, NIGHT, "legacy");
    assert.equal(existsSync(paths.state), false);
    assert.equal(existsSync(paths.worktree), false);
    assert.equal(drafts.length, 0);
  });

  it("reuses the pull request after a crash right after it was opened", async () => {
    const { prs, drafts } = fakePullRequests(true);
    const log = (entry: LogEntry): void => {
      logs.push(entry);
    };
    await assert.rejects(
      operate({ night: NIGHT, job: legacyJob(), repo }, { env: env(), pullRequests: prs, log }),
      /crew killed/,
    );
    const result = await operate({ night: NIGHT, job: legacyJob(), repo }, { env: env(), pullRequests: prs, log });
    assert.equal(result.prNumber, 101);
    assert.equal(drafts.length, 1);
    assert.equal(await surgeryCommits(), 1);
    assert.equal(fakeAttempts(env().TIRION_HOME, SESSION), 1);
    assert.equal(events("worktree-reused").length, 1);
    assert.equal(events("tirion-result-reused").length, 1);
    assert.equal(events("commit-reused").length, 1);
    assert.equal(events("pr-reused").length, 1);
  });

  it("repairs a worktree a kill left half made inside git worktree add, then operates once", async () => {
    const paths = surgeryPaths(repo, NIGHT, "legacy");
    await git(repo, ["worktree", "add", "--quiet", "-b", BRANCH, paths.worktree, "main"]);
    const gitDir = (await git(paths.worktree, ["rev-parse", "--absolute-git-dir"])).trim();
    // As the pull-the-plug drill left it: `.git` written, a HEAD that does not resolve, the worktree still locked.
    rmSync(join(gitDir, "HEAD"));
    writeFileSync(join(gitDir, "locked"), "initializing\n");
    const { prs, drafts } = fakePullRequests();
    const log = (entry: LogEntry): void => {
      logs.push(entry);
    };

    const result = await operate({ night: NIGHT, job: legacyJob(), repo }, { env: env(), pullRequests: prs, log });

    assert.equal(result.prNumber, 101);
    assert.equal(drafts.length, 1);
    assert.equal(await surgeryCommits(), 1);
    assert.equal(
      readFileSync(join(paths.worktree, JOB_FILE), "utf8"),
      readFileSync(join(FIXTURES_DIR, "legacy-job.after.txt"), "utf8"),
    );
    const repairs = events("worktree-repaired");
    assert.equal(repairs.length, 1);
    assert.equal(repairs[0].path, paths.worktree);
    assert.match(String(repairs[0].found), /^a half-made worktree: HEAD does not resolve/);
    assert.equal(events("worktree-created").length, 1);
  });

  it("retries exit 75 up to twice", async () => {
    const { prs } = fakePullRequests();
    const log = (entry: LogEntry): void => {
      logs.push(entry);
    };
    const result = await operate(
      { night: NIGHT, job: legacyJob(), repo },
      { env: env({ FAKE_TIRION_FAIL_TIMES: "2" }), pullRequests: prs, log },
    );
    assert.equal(result.prNumber, 101);
    assert.deepEqual(
      events("tirion-exited").map((entry) => entry.exitCode),
      [75, 75, 0],
    );
    assert.equal(fakeAttempts(env().TIRION_HOME, SESSION), 3);
  });

  it("gives up after the third lost connection, and a restart resumes the same session", async () => {
    const { prs, drafts } = fakePullRequests();
    const options = { env: env({ FAKE_TIRION_FAIL_TIMES: "3" }), pullRequests: prs, log: () => undefined };
    await assert.rejects(
      operate({ night: NIGHT, job: legacyJob(), repo }, options),
      /lost its provider connection on all 3 attempts/,
    );
    assert.equal(drafts.length, 0);
    const result = await operate({ night: NIGHT, job: legacyJob(), repo }, options);
    assert.equal(result.sessionId, fakeSessionId(SESSION));
    assert.equal(result.prNumber, 101);
    assert.equal(fakeAttempts(env().TIRION_HOME, SESSION), 4);
  });

  it("opens no pull request when Tirion changed nothing", async () => {
    const { prs, drafts } = fakePullRequests();
    const patch = join(root, "noop.patch.json");
    writeFileSync(patch, JSON.stringify({ files: [] }));
    const result = await operate(
      { night: NIGHT, job: legacyJob(), repo },
      { env: env({ TIRION_PASS_ENV: "FAKE_TIRION_PATCH", FAKE_TIRION_PATCH: patch }), pullRequests: prs, log: () => undefined },
    );
    assert.equal(result.prNumber, null);
    assert.equal(drafts.length, 0);
    assert.equal(await surgeryCommits(), 0);
  });

  it("refuses a worktree on the wrong branch, a bad night and a bad job id", async () => {
    const paths = surgeryPaths(repo, NIGHT, "legacy");
    await git(repo, ["worktree", "add", "-b", "other", paths.worktree, "main"]);
    const options = { env: env(), pullRequests: fakePullRequests().prs, log: () => undefined };
    await assert.rejects(operate({ night: NIGHT, job: legacyJob(), repo }, options), /is on other, not night/);
    await assert.rejects(operate({ night: "18-12-2026", job: legacyJob(), repo }, options), /YYYY-MM-DD/);
    await assert.rejects(operate({ night: NIGHT, job: { ...legacyJob(), id: "../x" }, repo }, options), /job id/);
    assert.equal(existsSync(paths.state), true);
  });
});

describe("interpretRun", () => {
  const base = { exitCode: 0, status: "succeeded", stdout: "", stderr: "", durationMs: 5 } as const;

  it("explains a run with no result", () => {
    assert.throws(() => interpretRun({ ...base, status: "timed_out" } as unknown as SubagentRunResult, 1), /timed_out/);
    assert.throws(() => interpretRun({ ...base, status: "cancelled" } as unknown as SubagentRunResult, 1), /cancelled/);
    assert.throws(
      () => interpretRun({ ...base, exitCode: 2, status: "failed", stderr: "bad flag" } as unknown as SubagentRunResult, 1),
      /exited with 2 and printed no result: bad flag/,
    );
  });
});
