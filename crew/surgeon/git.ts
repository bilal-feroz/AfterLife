// The git steps of a surgery. Each one looks before it acts, so running it
// again after a crash finds its own earlier result instead of doing it twice.

import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { execCommand, mustSucceed, type Exec } from "./exec.ts";

/**
 * Where the crew keeps its own state in a worktree, such as the task file. A
 * surgery commit never includes it, whether or not `.gitignore` lists it.
 */
export const CREW_STATE_DIR = ".afterlife";

export type GitIdentity = { name: string; email: string };

export type WorktreeRequest = {
  repo: string;
  path: string;
  branch: string;
  base: string;
  exec?: Exec;
};

function git(exec: Exec, cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(exec, "git", args, { cwd });
}

async function branchExists(exec: Exec, repo: string, branch: string): Promise<boolean> {
  const result = await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: repo,
  });
  return result.code === 0;
}

/** Reuse the worktree at `path`, or add it: on `branch` if that exists, else on a new branch from `base`. */
export async function ensureWorktree(request: WorktreeRequest): Promise<{ created: boolean }> {
  const exec = request.exec ?? execCommand;
  if (existsSync(join(request.path, ".git"))) {
    const current = (await git(exec, request.path, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if (current !== request.branch) {
      throw new Error(`worktree ${request.path} is on ${current}, not ${request.branch}`);
    }
    return { created: false };
  }
  await git(exec, request.repo, ["worktree", "prune"]);
  const known = await branchExists(exec, request.repo, request.branch);
  mkdirSync(dirname(request.path), { recursive: true });
  const args = known
    ? ["worktree", "add", request.path, request.branch]
    : ["worktree", "add", "-b", request.branch, request.path, request.base];
  await git(exec, request.repo, args);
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
