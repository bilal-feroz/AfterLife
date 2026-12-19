// `node crew/gatekeeper/check-pr.ts --pr <number> --night <YYYY-MM-DD> --job <job>`:
// judge a pull request the Surgeon opened, once, as the Gatekeeper's first
// round would. It waits for SonarQube's analysis of the head commit, reads the
// quality gate and the new issues, re-runs the job's crash matrix on the branch
// (at the points tonight's matrix probed, else MATRIX_POINTS) and waits for
// every CI check on the head commit. When the verdict is red, it writes the fix
// prompt it would send Tirion to `<worktree>/.afterlife/gate-<pr>-check.md`.
//
// It only reads GitHub and SonarQube: it sends nothing to Tirion, and does not
// push, merge, label or comment, nor touch the pull request's gate record. The
// worktree is the Surgeon's, `.afterlife/worktrees/<night>-<job>`; the branch is
// fetched first when this checkout does not have it.
//
// Live with AFTERLIFE_LIVE=1 (this checkout, `gh` and SonarQube Cloud), else on
// the keyless night's stand-ins. The last line on stdout is one JSON object
// with the verdict; the exit code is 0 when it is green, 1 when it is not, and
// 2 when the check could not be made.

import { parseArgs } from "node:util";
import { errorMessage, logLine, type Logger } from "../../services/kit/http.ts";
import { isMainModule, type Env } from "../../services/kit/service.ts";
import type { MatrixRow } from "../../chaos/matrix.ts";
import { requireNight } from "../coroner/manifest.ts";
import { crewJobNamed, surgeonJob, type CrewJob } from "../jobs.ts";
import { handsFor, type Hands } from "../keyless.ts";
import { branchMatrix, matrixPath, nightConfigFromEnv, readMatrixFile } from "../steps.ts";
import { surgeonSessionName } from "../surgeon/tirion.ts";
import { checkPullRequest, type PullRequestCheck, type RunMatrix } from "./gate.ts";

export type CheckArgs = { pr: number; night: string; job: string };

export type CheckScriptOptions = {
  /** The crew's root. Default: the current directory. */
  root?: string;
  env?: Env;
  /** Gets the Gatekeeper's JSON log lines. Default: stdout. */
  log?: Logger;
  /** Default: the hands AFTERLIFE_LIVE asks for (crew/keyless.ts). */
  hands?: (night: string) => Promise<Hands>;
  /** Default: the job's cells, run from the branch's code on fresh services. */
  runMatrix?: RunMatrix;
};

/** `--pr`, `--night` and `--job`, all required. Unknown arguments throw. */
export function checkArgsOf(args: readonly string[]): CheckArgs {
  const { values } = parseArgs({
    args: [...args],
    options: { pr: { type: "string" }, night: { type: "string" }, job: { type: "string" } },
    strict: true,
    allowPositionals: false,
  });
  const pr = Number(values.pr);
  if (values.pr === undefined || !/^\d+$/.test(values.pr.trim()) || !Number.isInteger(pr) || pr <= 0) {
    throw new RangeError(`--pr must be a pull request number, got ${values.pr ?? "nothing"}`);
  }
  if (values.night === undefined) {
    throw new RangeError("--night YYYY-MM-DD is required: the night whose Surgeon opened the pull request");
  }
  if (values.job === undefined) {
    throw new RangeError("--job is required: the job the Surgeon operated on, such as naive-omega");
  }
  return { pr, night: requireNight(values.night), job: values.job };
}

/** The registered job called `id`, which must be one the Surgeon operates on. */
export function operableJob(id: string): CrewJob {
  const job = crewJobNamed(id);
  if (!job.operable) {
    throw new RangeError(`${job.id} is not operable, so no surgery opened a pull request for it: ${job.note}`);
  }
  return job;
}

async function tonightsRows(path: string): Promise<MatrixRow[]> {
  try {
    return await readMatrixFile(path);
  } catch {
    // No matrix for the night: the re-run takes its points from MATRIX_POINTS.
    return [];
  }
}

/** What `node crew/gatekeeper/check-pr.ts --pr <n> --night <YYYY-MM-DD> --job <job>` does. */
export async function runCheckScript(args: readonly string[], options: CheckScriptOptions = {}): Promise<PullRequestCheck> {
  const { pr, night, job: jobId } = checkArgsOf(args);
  const job = operableJob(jobId);
  const root = options.root ?? process.cwd();
  const env = options.env ?? process.env;
  const log = options.log ?? logLine;
  const config = nightConfigFromEnv(env, root, log);
  const rows = await tonightsRows(matrixPath(config.morningDir, night));
  const hands = options.hands ?? ((tonight: string) => handsFor(config.mode, root, env, tonight));
  const crew = await hands(night);
  const sonar = await crew.sonar();
  try {
    return await checkPullRequest(
      { night, pr, sessionId: surgeonSessionName(night, job.id), job: surgeonJob(job, rows), repo: crew.repo },
      {
        runMatrix: options.runMatrix ?? branchMatrix(config, night, job, rows),
        env: sonar.env,
        github: crew.github,
        ci: crew.ci,
        log,
      },
    );
  } finally {
    await sonar.close();
  }
}

/** The check's last line on stdout. */
export function checkLine(check: PullRequestCheck): Record<string, unknown> {
  return {
    actor: "gatekeeper",
    event: "pull_request_checked",
    pr: check.pr,
    branch: check.branch,
    headSha: check.headSha,
    verdict: check.verdict,
    summary: check.summary,
    ci: check.findings?.ci?.summary ?? null,
    prompt: check.promptFile,
  };
}

/** 0 for a green verdict, 1 for any other. */
export function checkExitCode(check: Pick<PullRequestCheck, "verdict">): number {
  return check.verdict === "green" ? 0 : 1;
}

async function main(): Promise<void> {
  try {
    const check = await runCheckScript(process.argv.slice(2));
    logLine(checkLine(check));
    process.exitCode = checkExitCode(check);
  } catch (error) {
    logLine({ actor: "gatekeeper", event: "pull_request_check_failed", error: errorMessage(error) });
    process.exitCode = 2;
  }
}

if (isMainModule(import.meta.url)) {
  await main();
}
