import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { execCommand, mustSucceed, type Exec, type ExecResult } from "./exec.ts";
import {
  commitAll,
  ensureWorktree,
  hasChanges,
  inspectWorktree,
  isCrewStatePath,
  parseLsRemote,
  parseStatusPaths,
  removeStaleLocks,
  repositoryLockFiles,
  splitNul,
  worktreeLockFiles,
  type WorktreeRequest,
} from "./git.ts";

const IDENTITY = { name: "Surgeon", email: "surgeon@example.invalid" };
const BRANCH = "night/2026-12-18/legacy";
const WORKTREE_NAME = "2026-12-18-legacy";

type Logged = Record<string, unknown>;

function git(cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(execCommand, "git", args, { cwd });
}

async function seedRepo(dir: string, ignoreCrewState: boolean): Promise<void> {
  await git(dir, ["init", "--quiet", "-b", "main"]);
  const config = [
    ["core.autocrlf", "false"],
    ["commit.gpgsign", "false"],
    ["user.name", "Seed"],
    ["user.email", "seed@example.invalid"],
  ];
  for (const [key, value] of config) {
    await git(dir, ["config", key, value]);
  }
  writeFileSync(join(dir, "job.ts"), "before\n");
  if (ignoreCrewState) {
    writeFileSync(join(dir, ".gitignore"), ".afterlife/\n");
  }
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", "seed"]);
}

function writeCrewState(dir: string): void {
  mkdirSync(join(dir, ".afterlife"), { recursive: true });
  writeFileSync(join(dir, ".afterlife", "surgeon-task.md"), "# Surgery\n");
}

for (const ignoreCrewState of [true, false]) {
  const listed = ignoreCrewState ? "lists" : "does not list";

  describe(`git steps when .gitignore ${listed} .afterlife/`, () => {
    let dir: string;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "afterlife-surgeon-git-"));
      await seedRepo(dir, ignoreCrewState);
    });

    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("commits the job's changes and never the crew's state", async () => {
      writeFileSync(join(dir, "job.ts"), "after\n");
      writeFileSync(join(dir, "job.test.ts"), "test\n");
      writeCrewState(dir);
      assert.equal(await hasChanges(execCommand, dir), true);

      const sha = await commitAll(execCommand, dir, "fix: the job\n", IDENTITY);

      const files = await git(dir, ["show", "--name-only", "--format=", sha]);
      assert.deepEqual(files.trim().split("\n").sort(), ["job.test.ts", "job.ts"]);
      assert.equal((await git(dir, ["log", "-n", "1", "--format=%an <%ae>", sha])).trim(), "Surgeon <surgeon@example.invalid>");
      assert.equal((await git(dir, ["diff", "--cached", "--name-only"])).trim(), "");
      assert.equal(await hasChanges(execCommand, dir), false);
    });

    it("sees no changes when only the crew's state changed", async () => {
      writeCrewState(dir);
      assert.equal(await hasChanges(execCommand, dir), false);
    });

    it("sees a deleted file as a change", async () => {
      rmSync(join(dir, "job.ts"));
      assert.equal(await hasChanges(execCommand, dir), true);
      const sha = await commitAll(execCommand, dir, "fix: drop the job\n", IDENTITY);
      assert.equal((await git(dir, ["show", "--name-status", "--format=", sha])).trim(), "D\tjob.ts");
    });
  });
}

describe("git output parsing", () => {
  it("knows the crew's state paths", () => {
    assert.equal(isCrewStatePath(".afterlife"), true);
    assert.equal(isCrewStatePath(".afterlife/surgeon-task.md"), true);
    assert.equal(isCrewStatePath(".afterlife-not/x.ts"), false);
    assert.equal(isCrewStatePath("shop/.afterlife/x.ts"), false);
  });

  it("splits NUL-separated output and reads status paths", () => {
    assert.deepEqual(splitNul("a\0b c\0\0"), ["a", "b c"]);
    assert.deepEqual(parseStatusPaths(" M job.ts\0?? .afterlife/task.md\0D  old name.ts\0"), [
      "job.ts",
      ".afterlife/task.md",
      "old name.ts",
    ]);
    assert.deepEqual(parseStatusPaths(""), []);
  });

  it("reads the commit git ls-remote printed", () => {
    assert.equal(parseLsRemote(""), undefined);
    assert.equal(parseLsRemote("abc123\trefs/heads/night/x\n"), "abc123");
  });
});

/** A lock file as a killed git leaves it: last changed before this process started. */
function writeLockLeftByKill(file: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, "");
  const beforeTheKill = new Date(performance.timeOrigin - 60 * 60 * 1000);
  utimesSync(file, beforeTheKill, beforeTheKill);
}

type Call = { cwd: string | undefined; command: string };

/** A git that answers from `answers`, by its whole command line, and records every call. Any other command succeeds and prints nothing. */
function fakeGit(answers: Record<string, Partial<ExecResult>>): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (command, args, options = {}) => {
    const line = [command, ...args].join(" ");
    calls.push({ cwd: options.cwd, command: line });
    return { code: 0, stdout: "", stderr: "", ...answers[line] };
  };
  return { exec, calls };
}

describe("ensureWorktree with a fake git", () => {
  let dir: string;
  let repo: string;
  let path: string;
  let logs: Logged[];

  function request(exec: Exec): WorktreeRequest {
    return {
      repo,
      path,
      branch: BRANCH,
      base: "main",
      exec,
      log: (event, detail) => {
        logs.push({ event, ...detail });
      },
    };
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-surgeon-worktree-"));
    repo = join(dir, "repo");
    path = join(repo, ".afterlife", "worktrees", WORKTREE_NAME);
    logs = [];
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("removes, prunes and adds again a worktree whose .git is there but whose HEAD does not resolve", async () => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, ".git"), `gitdir: ${join(repo, ".git", "worktrees", WORKTREE_NAME)}\n`);
    writeFileSync(join(path, "half-checked-out.ts"), "half\n");
    const headError = "fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.";
    const pruned = `Removing worktrees/${WORKTREE_NAME}: gitdir file points to non-existent location`;
    const { exec, calls } = fakeGit({
      "git rev-parse --abbrev-ref HEAD": { code: 128, stderr: `${headError}\n` },
      "git rev-parse --git-common-dir": { stdout: ".git\n" },
      [`git worktree unlock ${path}`]: { code: 128, stderr: `fatal: '${path}' is not locked\n` },
      "git worktree prune --verbose": { stderr: `${pruned}\n` },
      [`git rev-parse --verify --quiet refs/heads/${BRANCH}`]: { code: 1 },
    });

    assert.deepEqual(await ensureWorktree(request(exec)), { created: true });

    assert.deepEqual(calls, [
      { cwd: path, command: "git rev-parse --abbrev-ref HEAD" },
      { cwd: repo, command: "git rev-parse --git-common-dir" },
      { cwd: repo, command: `git worktree unlock ${path}` },
      { cwd: repo, command: `git worktree remove --force --force ${path}` },
      { cwd: repo, command: "git worktree prune --verbose" },
      { cwd: repo, command: `git rev-parse --verify --quiet refs/heads/${BRANCH}` },
      { cwd: repo, command: `git worktree add -b ${BRANCH} ${path} main` },
    ]);
    assert.equal(existsSync(path), false, "the half-made folder is deleted before the worktree is added again");
    assert.deepEqual(logs, [
      {
        event: "worktree-repaired",
        path,
        found: `a half-made worktree: HEAD does not resolve: ${headError}`,
        removed: ["the worktree (git worktree remove)", `the folder ${path}`, pruned],
      },
    ]);
  });

  it("treats a folder without .git as half made without asking git about it, and adds the worktree on the existing branch", async () => {
    mkdirSync(path, { recursive: true });
    const { exec, calls } = fakeGit({
      "git rev-parse --git-common-dir": { stdout: ".git\n" },
      [`git worktree unlock ${path}`]: { code: 128 },
      [`git worktree remove --force --force ${path}`]: { code: 128 },
    });

    assert.deepEqual(await ensureWorktree(request(exec)), { created: true });

    assert.deepEqual(
      calls.map((call) => call.command),
      [
        "git rev-parse --git-common-dir",
        `git worktree unlock ${path}`,
        `git worktree remove --force --force ${path}`,
        "git worktree prune --verbose",
        `git rev-parse --verify --quiet refs/heads/${BRANCH}`,
        `git worktree add ${path} ${BRANCH}`,
      ],
    );
    assert.deepEqual(logs, [
      { event: "worktree-repaired", path, found: "a half-made worktree: the folder has no .git", removed: [`the folder ${path}`] },
    ]);
  });

  it("keeps throwing for a working worktree on another branch, and removes nothing", async () => {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, ".git"), "gitdir: elsewhere\n");
    const gitDir = join(dir, "git-dir");
    mkdirSync(gitDir);
    writeFileSync(join(gitDir, "index"), "");
    const { exec, calls } = fakeGit({
      "git rev-parse --abbrev-ref HEAD": { stdout: "other\n" },
      "git rev-parse --absolute-git-dir": { stdout: `${gitDir}\n` },
    });

    await assert.rejects(ensureWorktree(request(exec)), /is on other, not night\/2026-12-18\/legacy/);

    assert.deepEqual(
      calls.map((call) => call.command),
      ["git rev-parse --abbrev-ref HEAD", "git rev-parse --absolute-git-dir"],
    );
    assert.equal(existsSync(join(path, ".git")), true);
    assert.deepEqual(logs, []);
  });

  it("never takes the repository itself, or a folder holding it, for a worktree", async () => {
    const { exec, calls } = fakeGit({});
    await assert.rejects(ensureWorktree({ ...request(exec), path: repo }), /must not be the repository/);
    await assert.rejects(ensureWorktree({ ...request(exec), path: dir }), /must not be the repository/);
    assert.deepEqual(calls, []);
  });
});

describe("ensureWorktree against a real repository", () => {
  let dir: string;
  let path: string;
  let logs: Logged[];

  function request(): WorktreeRequest {
    return {
      repo: dir,
      path,
      branch: BRANCH,
      base: "main",
      log: (event, detail) => {
        logs.push({ event, ...detail });
      },
    };
  }

  async function gitDirOf(worktree: string): Promise<string> {
    return (await git(worktree, ["rev-parse", "--absolute-git-dir"])).trim();
  }

  /** The worktree is on the branch, checked out in full, with nothing changed. */
  async function assertWorking(): Promise<void> {
    assert.equal((await git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), BRANCH);
    assert.equal(readFileSync(join(path, "job.ts"), "utf8"), "before\n");
    assert.equal((await git(path, ["status", "--porcelain"])).trim(), "");
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-surgeon-worktree-"));
    await seedRepo(dir, true);
    path = join(dir, ".afterlife", "worktrees", WORKTREE_NAME);
    logs = [];
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  it("adds the worktree once, then reuses it with no repair", async () => {
    assert.deepEqual(await ensureWorktree(request()), { created: true });
    assert.deepEqual(await ensureWorktree(request()), { created: false });
    await assertWorking();
    assert.deepEqual(logs, []);
  });

  it("repairs a worktree whose HEAD a kill left missing", async () => {
    await ensureWorktree(request());
    writeFileSync(join(path, "left-by-the-kill.ts"), "half\n");
    rmSync(join(await gitDirOf(path), "HEAD"));
    await assert.rejects(git(path, ["rev-parse", "--abbrev-ref", "HEAD"]), /exited with/);

    assert.deepEqual(await ensureWorktree(request()), { created: true });

    await assertWorking();
    assert.equal(existsSync(join(path, "left-by-the-kill.ts")), false);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].event, "worktree-repaired");
    assert.equal(logs[0].path, path);
    assert.match(String(logs[0].found), /^a half-made worktree: HEAD does not resolve: /);
    const removed = logs[0].removed;
    assert.ok(Array.isArray(removed) && removed.length > 0, "the log names what was removed");
  });

  it("repairs a worktree whose checkout a kill cut short, still locked as initializing", async () => {
    await ensureWorktree(request());
    const gitDir = await gitDirOf(path);
    // What a kill inside the checkout of `git worktree add` leaves: the `.git` file and HEAD on
    // the branch, no index yet, the worktree still locked, and the checkout's index lock.
    for (const entry of readdirSync(path)) {
      if (entry !== ".git") {
        rmSync(join(path, entry), { recursive: true, force: true });
      }
    }
    rmSync(join(gitDir, "index"));
    writeFileSync(join(gitDir, "locked"), "initializing\n");
    writeLockLeftByKill(join(gitDir, "index.lock"));
    assert.deepEqual(await inspectWorktree(execCommand, path, BRANCH), {
      status: "half-made",
      reason: "it has no index: its checkout never finished",
    });

    assert.deepEqual(await ensureWorktree(request()), { created: true });

    await assertWorking();
    assert.doesNotMatch(await git(dir, ["worktree", "list", "--porcelain"]), /^locked/m);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].path, path);
    assert.match(String(logs[0].found), /its checkout never finished/);
  });

  it("removes the lock a killed git left in a worktree it reuses, and keeps a newer one", async () => {
    await ensureWorktree(request());
    const gitDir = await gitDirOf(path);
    const stale = join(gitDir, "index.lock");
    const fresh = join(gitDir, "HEAD.lock");
    writeLockLeftByKill(stale);
    writeFileSync(fresh, "");

    assert.deepEqual(await ensureWorktree(request()), { created: false });

    assert.equal(existsSync(stale), false);
    assert.equal(existsSync(fresh), true, "a lock newer than this process may belong to a git that is still running");
    assert.deepEqual(logs, [
      { event: "worktree-repaired", path, found: `a worktree on ${BRANCH}`, removed: [resolve(stale)] },
    ]);
    // The commit the stale index lock would have stopped now goes through.
    rmSync(fresh);
    writeFileSync(join(path, "job.ts"), "after\n");
    const sha = await commitAll(execCommand, path, "fix: the job\n", IDENTITY);
    assert.equal((await git(path, ["rev-parse", "HEAD"])).trim(), sha);
  });

  it("removes a branch lock a kill left inside git worktree add -b, then adds the worktree", async () => {
    const refLock = `${join(dir, ".git", "refs", "heads", ...BRANCH.split("/"))}.lock`;
    writeLockLeftByKill(refLock);

    assert.deepEqual(await ensureWorktree(request()), { created: true });

    await assertWorking();
    assert.equal(existsSync(refLock), false);
    assert.deepEqual(logs, [{ event: "worktree-repaired", path, found: "no worktree", removed: [refLock] }]);
  });

  it("keeps throwing for a working worktree on another branch", async () => {
    await git(dir, ["worktree", "add", "--quiet", "-b", "other", path, "main"]);
    await assert.rejects(ensureWorktree(request()), /is on other, not night\/2026-12-18\/legacy/);
    assert.equal((await git(path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim(), "other");
    assert.deepEqual(logs, []);
  });
});

describe("stale git locks", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-surgeon-locks-"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("removes only the locks last changed before the cut-off", () => {
    const old = join(dir, "old.lock");
    const young = join(dir, "young.lock");
    for (const [file, at] of [
      [old, 1_000_000],
      [young, 3_000_000],
    ] as const) {
      writeFileSync(file, "");
      utimesSync(file, new Date(at), new Date(at));
    }
    const missing = [join(dir, "missing.lock"), join(dir, "no-such-folder", "x.lock")];

    assert.deepEqual(removeStaleLocks([old, young, ...missing], 2_000_000), [old]);

    assert.equal(existsSync(old), false);
    assert.equal(existsSync(young), true);
  });

  it("names the locks of the repository and of one worktree", () => {
    const common = join("repo", ".git");
    assert.deepEqual(repositoryLockFiles(common, BRANCH), [
      join(common, "index.lock"),
      join(common, "config.lock"),
      join(common, "packed-refs.lock"),
      join(common, "refs", "heads", "night", "2026-12-18", "legacy.lock"),
    ]);
    const admin = join(common, "worktrees", WORKTREE_NAME);
    assert.deepEqual(worktreeLockFiles(admin), [join(admin, "index.lock"), join(admin, "HEAD.lock")]);
  });
});
