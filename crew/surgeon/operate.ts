// The Surgeon's operation: hand one red job to Tirion and turn its work into a
// pull request.
//
// 1. create or reuse the branch `night/<night>/<jobId>` in a worktree under `.afterlife/worktrees/`,
// 2. write the task file,
// 3. run Tirion through a SubagentSupervisor (sessions kept under `.afterlife/subagents/`), retrying exit 75 up to twice,
// 4. commit what Tirion changed, push the branch and open a pull request if none exists.
//
// Every step looks for its own result before acting. The surgery's state is
// saved under `.afterlife/surgeon/`, and the commit carries a `Surgeon-Session`
// trailer, so a crew restarted mid-surgery reuses the Tirion session, the
// commit and the pull request instead of making new ones. External effects run
// at least once, made safe by these look-before-you-act checks.
//
// A kill can stop any step halfway, and the step then runs again:
// - the worktree: ensureWorktree repairs one a killed `git worktree add` left
//   half made, and removes the lock files a killed git left (a killed
//   `git add` or `git commit` leaves the worktree's `index.lock`);
// - the task file and the surgery's state: written to a temp file, then
//   renamed; the task file is the same bytes on every run;
// - Tirion's session: Omega's store writes to a temp file, then renames, under
//   a lock whose dead owner is cleared; the restarted supervisor marks the
//   killed run failed, and Tirion resumes the same session (`--resume-existing`)
//   on the files it already changed;
// - the commit: found again by its trailer; a kill before the branch moved
//   leaves no commit, and the next run makes it;
// - the push: skipped when the remote already holds the commit;
// - the pull request: `gh pr list --head` looks before `gh pr create` acts.

import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  FileSubagentSessionStore,
  LocalSandbox,
  SubagentSupervisor,
  type SubagentProfile,
  type SubagentRunResult,
} from "@future-agi/omega-core";
import { execCommand, type Exec } from "./exec.ts";
import {
  commitAll,
  CREW_STATE_DIR,
  ensurePushed,
  ensureWorktree,
  findCommitWithTrailer,
  hasChanges,
  type GitIdentity,
} from "./git.ts";
import { ghPullRequests, type PullRequestDraft, type PullRequests } from "./github.ts";
import { isObject, logLine, nonEmpty, positiveInteger, writeFileAtomic, type Env, type Logger } from "./support.ts";
import { brokenInvariants, failingPointsOf, writeTaskFile, type SurgeonJob } from "./task-file.ts";
import {
  createTirionProfile,
  DEFAULT_TIMEOUT_SECONDS,
  deniesShellTool,
  EXIT_PROVIDER_CONNECTION_LOST,
  parseTirionResult,
  surgeonSessionName,
  tirionExtraArgs,
  type TirionOutcome,
  type TirionResult,
} from "./tirion.ts";

/** Retries after exit 75 ("provider connection lost, safe to retry"). */
export const MAX_RETRIES = 2;
/** The commit trailer that marks a surgery's commit. */
export const SESSION_TRAILER = "Surgeon-Session";

const NIGHT = /^\d{4}-\d{2}-\d{2}$/;
const JOB_ID = /^[A-Za-z0-9][\w-]*$/;

export type OperateInput = { night: string; job: SurgeonJob; repo: string };

export type OperateOptions = {
  env?: Env;
  exec?: Exec;
  pullRequests?: PullRequests;
  log?: Logger;
};

export type Operation = {
  branch: string;
  prNumber: number | null;
  sessionId: string;
  outcome: TirionOutcome;
  costUsd: number;
};

export type SurgeryPaths = {
  branch: string;
  worktree: string;
  taskFile: string;
  subagentStore: string;
  state: string;
};

type SurgeryState = {
  sessionName: string;
  branch: string;
  tirion?: TirionResult;
  tirionAttempts?: number;
  commit?: string;
  prNumber?: number;
};

type Surgery = {
  night: string;
  job: SurgeonJob;
  repo: string;
  paths: SurgeryPaths;
  sessionName: string;
  env: Env;
  exec: Exec;
  pullRequests: PullRequests;
  remote: string;
  base: string;
  identity: GitIdentity;
  timeoutSeconds: number;
  /** False when `TIRION_EXTRA_ARGS` turns Tirion's shell tool off. */
  canRunCommands: boolean;
  log: (event: string, detail?: Record<string, unknown>) => void;
};

export type TirionRunRequest = {
  profile: SubagentProfile;
  sessionName: string;
  worktree: string;
  storePath: string;
  task: string;
  maxRetries: number;
  log: (event: string, detail?: Record<string, unknown>) => void;
};

/** Where one surgery keeps its branch, worktree, task file, subagent sessions and state. */
export function surgeryPaths(repo: string, night: string, jobId: string): SurgeryPaths {
  const afterlife = join(resolve(repo), CREW_STATE_DIR);
  const worktree = join(afterlife, "worktrees", `${night}-${jobId}`);
  return {
    branch: `night/${night}/${jobId}`,
    worktree,
    taskFile: join(worktree, CREW_STATE_DIR, "surgeon-task.md"),
    subagentStore: join(afterlife, "subagents", "sessions.json"),
    state: join(afterlife, "surgeon", `${night}-${jobId}.json`),
  };
}

export function formatUsd(usd: number): string {
  return `$${usd.toFixed(4)}`;
}

/** The commit message: the job, Tirion's session id and the cost, and the trailer that finds it again. */
export function commitMessage(job: SurgeonJob, night: string, sessionName: string, tirion: TirionResult): string {
  return [
    `fix(${job.id}): Tirion's surgery from the night of ${night}`,
    "",
    `Job: ${job.id}`,
    `Tirion session: ${tirion.sessionId ?? sessionName}`,
    `Cost: ${formatUsd(tirion.costUsd)}`,
    `Outcome: ${tirion.outcome.status}`,
    "",
    `${SESSION_TRAILER}: ${sessionName}`,
    "",
  ].join("\n");
}

export function pullRequestDraft(surgery: {
  job: SurgeonJob;
  night: string;
  branch: string;
  base: string;
  sessionName: string;
  tirion: TirionResult;
}): PullRequestDraft {
  const invariants = brokenInvariants(failingPointsOf(surgery.job)).map((name) => `\`${name}\``);
  const body = [
    `The Chaos Lab found the job \`${surgery.job.id}\` red on the night of ${surgery.night}, and the Surgeon handed it to Tirion.`,
    "",
    `- Invariants to restore: ${invariants.length === 0 ? "(none named)" : invariants.join(", ")}`,
    `- Tirion session: \`${surgery.tirion.sessionId ?? surgery.sessionName}\` (name \`${surgery.sessionName}\`)`,
    `- Outcome: ${surgery.tirion.outcome.status}`,
    `- Cost: ${formatUsd(surgery.tirion.costUsd)}`,
    "",
    "## Tirion's summary",
    "",
    surgery.tirion.finalText.trim() || "(Tirion wrote no summary.)",
    "",
  ].join("\n");
  return {
    branch: surgery.branch,
    base: surgery.base,
    title: `fix(${surgery.job.id}): Surgeon's fix from the night of ${surgery.night}`,
    body,
  };
}

function readState(path: string): SurgeryState | undefined {
  try {
    const json: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isObject(json) && typeof json.sessionName === "string" ? (json as SurgeryState) : undefined;
  } catch {
    // Missing or unreadable: start over; every step still looks before it acts.
    return undefined;
  }
}

function saveState(path: string, state: SurgeryState): void {
  writeFileAtomic(path, `${JSON.stringify(state, null, 2)}\n`);
}

/** What one finished Tirion run means: its parsed result, or an error saying why there is none. */
export function interpretRun(run: SubagentRunResult, attempts: number): TirionResult {
  if (run.exitCode === EXIT_PROVIDER_CONNECTION_LOST) {
    throw new Error(`Tirion lost its provider connection on all ${attempts} attempts`);
  }
  if (run.status === "timed_out" || run.status === "cancelled") {
    throw new Error(`Tirion's run was ${run.status} after ${run.durationMs} ms`);
  }
  const result = parseTirionResult(run.stdout);
  if (result === undefined) {
    throw new Error(`Tirion exited with ${run.exitCode} and printed no result: ${run.stderr.trim()}`);
  }
  return result;
}

async function runOnce(supervisor: SubagentSupervisor, request: TirionRunRequest): Promise<SubagentRunResult> {
  const sandbox = new LocalSandbox({ mode: "local", root: request.worktree, timeoutMs: request.profile.timeoutMs });
  try {
    const started = await supervisor.start({ task: request.task, profile: request.profile, sandbox, stdin: "" });
    const finished = await supervisor.wait(started.id);
    if (finished.result === undefined) {
      throw new Error(`Tirion's subagent session ${finished.id} ended ${finished.status}: ${finished.message ?? finished.error ?? ""}`);
    }
    return finished.result;
  } finally {
    await sandbox.dispose();
  }
}

/** Run Tirion under a SubagentSupervisor with a file session store; exit 75 is retried up to `maxRetries` times. */
export async function runTirion(request: TirionRunRequest): Promise<{ result: TirionResult; attempts: number }> {
  mkdirSync(dirname(request.storePath), { recursive: true });
  // A stable supervisor id lets a restarted crew sweep the sessions a killed one left running:
  // Omega only sweeps records whose supervisorId matches.
  const supervisor = new SubagentSupervisor({
    supervisorId: `surgeon-${request.sessionName}`,
    store: new FileSubagentSessionStore(request.storePath),
  });
  try {
    await supervisor.sweepStaleSessions("The crew stopped before this Tirion run finished.");
    let attempts = 0;
    let run: SubagentRunResult;
    do {
      attempts += 1;
      run = await runOnce(supervisor, request);
      request.log("tirion-exited", { attempt: attempts, exitCode: run.exitCode, status: run.status });
    } while (run.exitCode === EXIT_PROVIDER_CONNECTION_LOST && attempts <= request.maxRetries);
    return { result: interpretRun(run, attempts), attempts };
  } finally {
    supervisor.dispose();
  }
}

async function prepareWorktree(surgery: Surgery): Promise<string> {
  const { created } = await ensureWorktree({
    repo: surgery.repo,
    path: surgery.paths.worktree,
    branch: surgery.paths.branch,
    base: surgery.base,
    exec: surgery.exec,
    log: surgery.log,
  });
  surgery.log(created ? "worktree-created" : "worktree-reused", { branch: surgery.paths.branch });
  const failingPoints = failingPointsOf(surgery.job);
  const taskFile = writeTaskFile({
    job: surgery.job,
    failingPoints,
    invariants: brokenInvariants(failingPoints),
    canRunCommands: surgery.canRunCommands,
    specPath: surgery.paths.taskFile,
  });
  surgery.log("task-file-written", { path: taskFile.path });
  return taskFile.path;
}

async function ensureTirionResult(surgery: Surgery, state: SurgeryState, taskFile: string): Promise<TirionResult> {
  if (state.tirion !== undefined) {
    surgery.log("tirion-result-reused", { sessionName: surgery.sessionName });
    return state.tirion;
  }
  const profile = createTirionProfile(
    { taskFile, worktree: surgery.paths.worktree, sessionName: surgery.sessionName, timeoutSeconds: surgery.timeoutSeconds },
    surgery.env,
  );
  const { result, attempts } = await runTirion({
    profile,
    sessionName: surgery.sessionName,
    worktree: surgery.paths.worktree,
    storePath: surgery.paths.subagentStore,
    task: `Surgery on ${surgery.job.id} for the night of ${surgery.night}: ${taskFile}`,
    maxRetries: MAX_RETRIES,
    log: surgery.log,
  });
  saveState(surgery.paths.state, { ...state, tirion: result, tirionAttempts: attempts });
  surgery.log("tirion-finished", { sessionId: result.sessionId, outcome: result.outcome.status, attempts });
  return result;
}

async function ensureCommitted(surgery: Surgery, tirion: TirionResult): Promise<string | undefined> {
  const worktree = surgery.paths.worktree;
  const existing = await findCommitWithTrailer(surgery.exec, worktree, SESSION_TRAILER, surgery.sessionName);
  if (existing !== undefined) {
    surgery.log("commit-reused", { commit: existing });
    return existing;
  }
  if (!(await hasChanges(surgery.exec, worktree))) {
    surgery.log("no-changes", { sessionName: surgery.sessionName });
    return undefined;
  }
  const message = commitMessage(surgery.job, surgery.night, surgery.sessionName, tirion);
  const commit = await commitAll(surgery.exec, worktree, message, surgery.identity);
  surgery.log("committed", { commit });
  return commit;
}

async function ensurePullRequest(surgery: Surgery, tirion: TirionResult): Promise<number> {
  const pushed = await ensurePushed(surgery.exec, surgery.paths.worktree, surgery.remote, surgery.paths.branch);
  surgery.log(pushed.pushed ? "pushed" : "push-reused", { commit: pushed.sha });
  const existing = await surgery.pullRequests.find(surgery.paths.branch);
  if (existing !== undefined) {
    surgery.log("pr-reused", { prNumber: existing });
    return existing;
  }
  const prNumber = await surgery.pullRequests.create(
    pullRequestDraft({ ...surgery, branch: surgery.paths.branch, tirion }),
  );
  surgery.log("pr-opened", { prNumber });
  return prNumber;
}

function validate(input: OperateInput): void {
  if (!NIGHT.test(input.night)) {
    throw new RangeError(`night must be YYYY-MM-DD, got ${input.night}`);
  }
  if (!JOB_ID.test(input.job.id)) {
    throw new RangeError(`job id must be letters, digits, '-' or '_', got ${input.job.id}`);
  }
}

function surgeryFor(input: OperateInput, options: OperateOptions): Surgery {
  const env = options.env ?? process.env;
  const exec = options.exec ?? execCommand;
  const repo = resolve(input.repo);
  const logger = options.log ?? logLine;
  return {
    night: input.night,
    job: input.job,
    repo,
    paths: surgeryPaths(repo, input.night, input.job.id),
    sessionName: surgeonSessionName(input.night, input.job.id),
    env,
    exec,
    pullRequests: options.pullRequests ?? ghPullRequests({ cwd: repo, bin: nonEmpty(env.GH_BIN), exec }),
    remote: nonEmpty(env.AFTERLIFE_GIT_REMOTE) ?? "origin",
    base: nonEmpty(env.AFTERLIFE_BASE_BRANCH) ?? "main",
    identity: {
      name: nonEmpty(env.AFTERLIFE_GIT_NAME) ?? "AFTERLIFE Surgeon",
      email: nonEmpty(env.AFTERLIFE_GIT_EMAIL) ?? "surgeon@afterlife.invalid",
    },
    timeoutSeconds: positiveInteger(env, "TIRION_TIMEOUT_SECONDS", DEFAULT_TIMEOUT_SECONDS),
    // Read here, before any step acts, so an invalid TIRION_EXTRA_ARGS stops the surgery at once.
    canRunCommands: !deniesShellTool(tirionExtraArgs(env)),
    log: (event, detail = {}) =>
      logger({ at: new Date().toISOString(), actor: "surgeon", night: input.night, job: input.job.id, event, ...detail }),
  };
}

/** Operate on one job: Tirion fixes it in its own worktree, and the fix lands as a pull request. */
export async function operate(input: OperateInput, options: OperateOptions = {}): Promise<Operation> {
  validate(input);
  const surgery = surgeryFor(input, options);
  const known = readState(surgery.paths.state);
  // The session name is saved before Tirion starts, so a restarted crew resumes the same conversation.
  const state: SurgeryState = known ?? { sessionName: surgery.sessionName, branch: surgery.paths.branch };
  saveState(surgery.paths.state, state);
  const taskFile = await prepareWorktree(surgery);
  const tirion = await ensureTirionResult(surgery, state, taskFile);
  const operation = {
    branch: surgery.paths.branch,
    sessionId: tirion.sessionId ?? surgery.sessionName,
    outcome: tirion.outcome,
    costUsd: tirion.costUsd,
  };
  const commit = await ensureCommitted(surgery, tirion);
  if (commit === undefined) {
    return { ...operation, prNumber: null };
  }
  const prNumber = await ensurePullRequest(surgery, tirion);
  saveState(surgery.paths.state, { ...state, tirion, commit, prNumber });
  return { ...operation, prNumber };
}
