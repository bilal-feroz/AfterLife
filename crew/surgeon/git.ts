// The git steps of a surgery. Each one looks before it acts, so running it
// again after a crash finds its own earlier result instead of doing it twice.
// What a killed git left half done is repaired, not trusted (ensureWorktree).

import { existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { execCommand, mustSucceed, type Exec, type ExecResult } from "./exec.ts";
import { logLine } from "./support.ts";

/**
 * Where the crew keeps its own state in a worktree, such as the task file. A
 * surgery commit never includes it, whether or not `.gitignore` lists it.
 */
export const CREW_STATE_DIR = ".afterlife";

export type GitIdentity = { name: string; email: string };

/** Gets one event; the caller writes it as one JSON line. */
export type GitLog = (event: string, detail: Record<string, unknown>) => void;

export type WorktreeRequest = {
  repo: string;
  path: string;
  branch: string;
  base: string;
  exec?: Exec;
  /** Gets one `worktree-repaired` event per repair. Default: one JSON line on standard output. */
  log?: GitLog;
  /**
   * A git lock file last changed before this moment (ms since the epoch) was
   * left by a git that a kill stopped. Default: when this process started. The
   * crew runs its git commands one at a time and waits for each, so after a
   * restart no git of its own can still hold a lock that old.
   */
  staleBefore?: number;
};

/** What is at a worktree's path. */
export type WorktreeHealth =
  | { status: "absent" }
  | { status: "ready"; gitDir: string }
  | { status: "half-made"; reason: string };

type WorktreeContext = Required<WorktreeRequest>;

function git(exec: Exec, cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(exec, "git", args, { cwd });
}

/** What a git command said: its error output, else its standard output. */
function said(result: ExecResult): string {
  return result.stderr.trim() || result.stdout.trim();
}

async function branchExists(exec: Exec, repo: string, branch: string): Promise<boolean> {
  const result = await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repo,
  });
  return result.code === 0;
}

function logToStdout(event: string, detail: Record<string, unknown>): void {
  logLine({ at: new Date().toISOString(), actor: "git", event, ...detail });
}

function worktreeContext(request: WorktreeRequest): WorktreeContext {
  return {
    ...request,
    exec: request.exec ?? execCommand,
    log: request.log ?? logToStdout,
    staleBefore: request.staleBefore ?? performance.timeOrigin,
  };
}

/**
 * What is at `path`: nothing, a worktree on `branch` that git can use, or what
 * a killed `git worktree add` left there. That one writes `.git` first, then
 * HEAD, and the index last, when its checkout is done; a kill in between leaves
 * a `.git` whose HEAD does not resolve, or a worktree with no index. A working
 * worktree on another branch is a real conflict, not a crash leftover, and throws.
 */
export async function inspectWorktree(exec: Exec, path: string, branch: string): Promise<WorktreeHealth> {
  if (!existsSync(path)) {
    return { status: "absent" };
  }
  // Without a `.git` of its own, git would answer for the repository around the folder.
  if (!existsSync(join(path, ".git"))) {
    return { status: "half-made", reason: "the folder has no .git" };
  }
  const head = await exec("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: path });
  if (head.code !== 0) {
    return { status: "half-made", reason: `HEAD does not resolve: ${said(head)}` };
  }
  const gitDir = resolve(path, (await git(exec, path, ["rev-parse", "--absolute-git-dir"])).trim());
  if (!existsSync(join(gitDir, "index"))) {
    return { status: "half-made", reason: "it has no index: its checkout never finished" };
  }
  const current = head.stdout.trim();
  if (current !== branch) {
    throw new Error(`worktree ${path} is on ${current}, not ${branch}`);
  }
  return { status: "ready", gitDir };
}

/** The lock files git takes in the repository's own folder to change its index, config and refs, `branch` included. */
export function repositoryLockFiles(commonDir: string, branch: string): string[] {
  return [
    join(commonDir, "index.lock"),
    join(commonDir, "config.lock"),
    join(commonDir, "packed-refs.lock"),
    join(commonDir, "refs", "heads", `${branch}.lock`),
  ];
}

/** The lock files git takes in one worktree's git folder to change its index and its HEAD. */
export function worktreeLockFiles(gitDir: string): string[] {
  return [join(gitDir, "index.lock"), join(gitDir, "HEAD.lock")];
}

/**
 * Remove each of `files` that was last changed before `staleBefore`: a git a
 * kill stopped left it, and the next git that needs it would fail with "File
 * exists". A newer lock may belong to a git that is still running, and stays.
 * Returns the files removed.
 */
export function removeStaleLocks(files: readonly string[], staleBefore: number): string[] {
  const removed: string[] = [];
  for (const file of files) {
    const changed = changedAt(file);
    if (changed !== undefined && changed < staleBefore) {
      rmSync(file, { force: true });
      removed.push(file);
    }
  }
  return removed;
}

/** When `file` was last changed, or undefined when there is no such file. */
function changedAt(file: string): number | undefined {
  try {
    return statSync(file).mtimeMs;
  } catch {
    // No such file, or no such folder above it: there is no lock to remove.
    return undefined;
  }
}

async function commonDirOf(exec: Exec, repo: string): Promise<string> {
  return resolve(repo, (await git(exec, repo, ["rev-parse", "--git-common-dir"])).trim());
}

/**
 * Take away what a killed `git worktree add` left at the worktree's path. It
 * is unlocked first: the killed add left it locked ("initializing"), and
 * `git worktree prune` never forgets a locked worktree. Either git command may
 * fail on what the kill left; the folder is then deleted here. Returns what
 * was removed.
 */
async function clearHalfMadeWorktree(ctx: WorktreeContext): Promise<string[]> {
  const removed: string[] = [];
  const unlocked = await ctx.exec("git", ["worktree", "unlock", ctx.path], { cwd: ctx.repo });
  if (unlocked.code === 0) {
    removed.push("its lock (git worktree unlock)");
  }
  const removal = await ctx.exec("git", ["worktree", "remove", "--force", "--force", ctx.path], { cwd: ctx.repo });
  if (removal.code === 0) {
    removed.push("the worktree (git worktree remove)");
  }
  if (existsSync(ctx.path)) {
    rmSync(ctx.path, { recursive: true, force: true, maxRetries: 5 });
    removed.push(`the folder ${ctx.path}`);
  }
  return removed;
}

/** `git worktree prune`: forget the worktrees whose folder is gone. Returns the lines in which git named them. */
async function pruneWorktrees(ctx: WorktreeContext): Promise<string[]> {
  const pruned = await ctx.exec("git", ["worktree", "prune", "--verbose"], { cwd: ctx.repo });
  if (pruned.code !== 0) {
    throw new Error(`git worktree prune --verbose exited with ${pruned.code}: ${said(pruned)}`);
  }
  return `${pruned.stdout}\n${pruned.stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

async function addWorktree(ctx: WorktreeContext): Promise<void> {
  const known = await branchExists(ctx.exec, ctx.repo, ctx.branch);
  mkdirSync(dirname(ctx.path), { recursive: true });
  const args = known
    ? ["worktree", "add", ctx.path, ctx.branch]
    : ["worktree", "add", "-b", ctx.branch, ctx.path, ctx.base];
  await git(ctx.exec, ctx.repo, args);
}

/**
 * Clear the way to add the worktree: what a killed add left at its path, git's
 * record of worktrees whose folder is gone, and stale locks. Returns what was removed.
 */
async function clearTheWay(ctx: WorktreeContext, health: WorktreeHealth, commonDir: string): Promise<string[]> {
  const removed: string[] = health.status === "half-made" ? await clearHalfMadeWorktree(ctx) : [];
  removed.push(...(await pruneWorktrees(ctx)));
  const adminDir = join(commonDir, "worktrees", basename(ctx.path));
  removed.push(
    ...removeStaleLocks([...worktreeLockFiles(adminDir), ...repositoryLockFiles(commonDir, ctx.branch)], ctx.staleBefore),
  );
  return removed;
}

function describeFound(health: WorktreeHealth, branch: string): string {
  if (health.status === "half-made") {
    return `a half-made worktree: ${health.reason}`;
  }
  return health.status === "ready" ? `a worktree on ${branch}` : "no worktree";
}

/** A repair deletes what is at `path`, so `path` must never be the repository or hold it. */
function assertPathOutsideRepo(path: string, repo: string): void {
  const fromPath = relative(resolve(path), resolve(repo));
  const outside = fromPath === ".." || fromPath.startsWith(`..${sep}`) || isAbsolute(fromPath);
  if (!outside) {
    throw new Error(`the worktree path ${path} must not be the repository ${repo} or hold it`);
  }
}

/**
 * Reuse the worktree at `path`, or add it: on `branch` if that exists, else on
 * a new branch from `base`. Safe to run again after a kill at any point:
 * - a worktree a killed `git worktree add` left half made is removed, git's
 *   record of it pruned, and the worktree added again;
 * - lock files a killed git left (older than `staleBefore`) are removed, so the
 *   next git does not fail on them;
 * - a working worktree on another branch is a real conflict and throws.
 * Every repair is logged as one `worktree-repaired` event naming the path and what was removed.
 */
export async function ensureWorktree(request: WorktreeRequest): Promise<{ created: boolean }> {
  const ctx = worktreeContext(request);
  assertPathOutsideRepo(ctx.path, ctx.repo);
  const health = await inspectWorktree(ctx.exec, ctx.path, ctx.branch);
  const commonDir = await commonDirOf(ctx.exec, ctx.repo);
  const removed =
    health.status === "ready"
      ? removeStaleLocks([...worktreeLockFiles(health.gitDir), ...repositoryLockFiles(commonDir, ctx.branch)], ctx.staleBefore)
      : await clearTheWay(ctx, health, commonDir);
  if (removed.length > 0) {
    ctx.log("worktree-repaired", { path: ctx.path, found: describeFound(health, ctx.branch), removed });
  }
  if (health.status === "ready") {
    return { created: false };
  }
  await addWorktree(ctx);
  return { created: true };
}

/** Whether a path git printed (relative, with `/`) is part of the crew's own state. */
export function isCrewStatePath(path: string): boolean {
  return path === CREW_STATE_DIR || path.startsWith(`${CREW_STATE_DIR}/`);
}

/** The entries of NUL-separated git output (`-z`), without blanks. */
export function splitNul(stdout: string): string[] {
  return stdout.split("\0").filter((entry) => entry !== "");
}

/** The paths in `git status --porcelain=v1 -z --no-renames` output: two status letters, a space, the path. */
export function parseStatusPaths(stdout: string): string[] {
  return splitNul(stdout).map((entry) => entry.slice(3));
}

/** Whether the worktree has changes outside the crew's own state. */
export async function hasChanges(exec: Exec, worktree: string): Promise<boolean> {
  const status = await git(exec, worktree, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
    "--no-renames",
  ]);
  return parseStatusPaths(status).some((path) => !isCrewStatePath(path));
}

/**
 * Stage every change, then unstage the crew's state. A plain `git add -A` never
 * fails on ignored paths, unlike a pathspec that names one, so this works
 * whether or not `.gitignore` lists the crew's state.
 */
export async function stageAllButCrewState(exec: Exec, worktree: string): Promise<void> {
  await git(exec, worktree, ["add", "-A"]);
  const staged = splitNul(await git(exec, worktree, ["diff", "--cached", "--name-only", "--no-renames", "-z"]));
  if (staged.some(isCrewStatePath)) {
    await git(exec, worktree, ["reset", "--quiet", "--", CREW_STATE_DIR]);
  }
}

/** The newest commit on HEAD whose message has the line `<trailer>: <value>`. */
export async function findCommitWithTrailer(
  exec: Exec,
  worktree: string,
  trailer: string,
  value: string,
): Promise<string | undefined> {
  const sha = await git(exec, worktree, [
    "log",
    "-n",
    "1",
    "--format=%H",
    `--grep=^${trailer}: ${value}$`,
    "HEAD",
  ]);
  return sha.trim() === "" ? undefined : sha.trim();
}

export function commitMessageOf(exec: Exec, worktree: string, sha: string): Promise<string> {
  return git(exec, worktree, ["log", "-n", "1", "--format=%B", sha]);
}

/** Stage everything outside the crew's state and commit it. Returns the new commit. */
export async function commitAll(
  exec: Exec,
  worktree: string,
  message: string,
  identity: GitIdentity,
): Promise<string> {
  await stageAllButCrewState(exec, worktree);
  await mustSucceed(
    exec,
    "git",
    ["-c", `user.name=${identity.name}`, "-c", `user.email=${identity.email}`, "commit", "--quiet", "--file=-"],
    { cwd: worktree, input: message },
  );
  return (await git(exec, worktree, ["rev-parse", "HEAD"])).trim();
}

/** The commit `git ls-remote` printed first, if any. */
export function parseLsRemote(stdout: string): string | undefined {
  const sha = stdout.trim().split(/\s+/)[0];
  return sha === undefined || sha === "" ? undefined : sha;
}

/** Push HEAD to `remote` as `branch`, unless the remote already has exactly that commit. */
export async function ensurePushed(
  exec: Exec,
  worktree: string,
  remote: string,
  branch: string,
): Promise<{ pushed: boolean; sha: string }> {
  const sha = (await git(exec, worktree, ["rev-parse", "HEAD"])).trim();
  const listed = await git(exec, worktree, ["ls-remote", "--heads", remote, `refs/heads/${branch}`]);
  if (parseLsRemote(listed) === sha) {
    return { pushed: false, sha };
  }
  await git(exec, worktree, ["push", "--quiet", "--set-upstream", remote, `HEAD:refs/heads/${branch}`]);
  return { pushed: true, sha };
}
