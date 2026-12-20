// The crew's job registry: every job the Chaos Lab probes, and whether the
// Surgeon may operate on it.
//
// - legacy: red, but not operable. It is replaced by the AFTERLIFE port, not patched.
// - naive-omega: operable. Tirion may change the port and its test.
// - afterlife-omega: the reference port. Not operable.
//
// The Surgeon takes the operable job with the most red cells. A red cell is
// one that ran and broke an invariant; a cell that could not run (its row has
// an `error`, such as a dropped connection) is not red, as nothing in the
// job's code can fix it. The Gatekeeper re-runs that job's cells on the
// Surgeon's branch, so an operable job also names its script and the export
// that runs (or resumes) one order: the branch's copy of that code is what the
// re-run kills and restarts.

import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { CrashJob } from "../chaos/harness.ts";
import { durableJobEnv, restartContext } from "../chaos/jobs.ts";
import type { MatrixRow } from "../chaos/matrix.ts";
import type { TriageEntry } from "./clerk/facts.ts";
import { NAIVE_ACTOR } from "../shop/jobs/durable/fulfil-order.naive.ts";
import { durableOutcomeLogEntry, type FulfilOrder } from "../shop/jobs/durable/kit.ts";
import type { SurgeonJob } from "./surgeon/task-file.ts";

/** A durable port's code, as the Gatekeeper's re-run loads it from a branch. */
export type PortCode = {
  /** The script a cell runs as a child process, relative to the repository. */
  script: string;
  /** The export of that script that fulfils or resumes one order: the restart path. */
  run: string;
  /** Names the port in its log lines. */
  actor: string;
};

export type CrewJob = {
  /** The job's name in the crash matrix (chaos/jobs.ts). */
  id: string;
  operable: boolean;
  /** Why it is or is not operable, as the night's log says it. */
  note: string;
  /** The files Tirion may change, relative to the repository. Empty for a job that is not operable. */
  files: readonly string[];
  /** Set for an operable job: the code the Gatekeeper's re-run loads from the branch. */
  port?: PortCode;
};

export const CREW_JOBS: readonly CrewJob[] = [
  {
    id: "legacy",
    operable: false,
    note: "it is replaced by the AFTERLIFE port, not patched",
    files: [],
  },
  {
    id: "naive-omega",
    operable: true,
    note: "the first Omega port; the Surgeon may fix it",
    files: ["shop/jobs/durable/fulfil-order.naive.ts", "shop/jobs/durable/fulfil-order.naive.test.ts"],
    port: { script: "shop/jobs/durable/fulfil-order.naive.ts", run: "fulfilOrderNaive", actor: NAIVE_ACTOR },
  },
  {
    id: "afterlife-omega",
    operable: false,
    note: "it is the reference port",
    files: [],
  },
];

export type PatientChoice =
  | { status: "chosen"; job: CrewJob; red: number }
  | { status: "none"; reason: string };

/** The registered job called `id`. Throws for an id no job has. */
export function crewJobNamed(id: string, jobs: readonly CrewJob[] = CREW_JOBS): CrewJob {
  const job = jobs.find((candidate) => candidate.id === id);
  if (job === undefined) {
    throw new RangeError(`no registered job is called ${id}; known jobs: ${jobs.map((known) => known.id).join(", ")}`);
  }
  return job;
}

/** Whether a cell ran and broke an invariant. A cell that could not run (it has an `error`) is not red. */
export function isRedCell(row: Pick<MatrixRow, "ok" | "error">): boolean {
  return !row.ok && row.error === undefined;
}

/** Whether a cell could not run: its row carries the `error` that stopped it. */
export function couldNotRun(row: Pick<MatrixRow, "error">): boolean {
  return row.error !== undefined;
}

/** How many of `job`'s cells are red: they ran and broke an invariant. */
export function redCount(rows: readonly MatrixRow[], job: string): number {
  return rows.filter((row) => row.job === job && isRedCell(row)).length;
}

/** How many of `job`'s cells could not run. */
export function couldNotRunCount(rows: readonly MatrixRow[], job: string): number {
  return rows.filter((row) => row.job === job && couldNotRun(row)).length;
}

/** Why the Surgeon has nobody to operate on: no operable job is red, and which red jobs it may not touch. */
export function noPatientReason(rows: readonly MatrixRow[], jobs: readonly CrewJob[] = CREW_JOBS): string {
  const untouchable = jobs
    .filter((job) => !job.operable && redCount(rows, job.id) > 0)
    .map((job) => `${job.id} is red but not operable: ${job.note}`);
  return ["no operable job has a red cell", ...untouchable].join("; ");
}

/**
 * The operable job with the most red cells; a tie goes to the job registered
 * first. A job whose only non-green cells could not run is never chosen.
 */
export function choosePatient(rows: readonly MatrixRow[], jobs: readonly CrewJob[] = CREW_JOBS): PatientChoice {
  let chosen: { job: CrewJob; red: number } | undefined;
  for (const job of jobs.filter((candidate) => candidate.operable)) {
    const red = redCount(rows, job.id);
    if (red > 0 && (chosen === undefined || red > chosen.red)) {
      chosen = { job, red };
    }
  }
  return chosen === undefined
    ? { status: "none", reason: noPatientReason(rows, jobs) }
    : { status: "chosen", job: chosen.job, red: chosen.red };
}

/** Why an operable job with no red cell was left alone: it is green, or none of its cells that ran is red. */
function notRedReason(notRun: number): string {
  return notRun === 0 ? "it is green" : `none of its cells that ran is red; ${notRun} could not run`;
}

/**
 * Why the Surgeon did or did not operate on a job with `red` red cells and
 * `notRun` cells that could not run; `job` is undefined for a job the
 * registry does not know.
 */
export function triageReason(job: CrewJob | undefined, red: number, chosen: boolean, notRun = 0): string {
  if (job === undefined) {
    return "it is not in the crew's job registry";
  }
  if (chosen) {
    return "it is the operable job with the most red cells";
  }
  if (!job.operable) {
    return job.note;
  }
  return red === 0 ? notRedReason(notRun) : "another operable job had more red cells";
}

/**
 * The Surgeon's verdict on every job of the matrix, in the order the matrix
 * first names it: how red it is, whether it is operated on, and why. The
 * Surgeon logs it, so the Morning Report can say why a red job was left alone.
 */
export function surgeonTriage(rows: readonly MatrixRow[], jobs: readonly CrewJob[] = CREW_JOBS): TriageEntry[] {
  const choice = choosePatient(rows, jobs);
  const chosen = choice.status === "chosen" ? choice.job.id : undefined;
  return [...new Set(rows.map((row) => row.job))].map((name) => {
    const red = redCount(rows, name);
    const job = jobs.find((candidate) => candidate.id === name);
    const reason = triageReason(job, red, name === chosen, couldNotRunCount(rows, name));
    return { job: name, red, operated: name === chosen, reason };
  });
}

/** How to re-run one job's crash matrix from the shell. */
export function matrixCommandOf(job: CrewJob): string {
  return `MATRIX_JOBS=${job.id} node chaos/matrix-cli.ts`;
}

/** The job as the Surgeon and the Gatekeeper take it: its files, its rows of the matrix and how to re-run them. */
export function surgeonJob(job: CrewJob, rows: readonly MatrixRow[]): SurgeonJob {
  return {
    id: job.id,
    files: job.files,
    rows: rows.filter((row) => row.job === job.id),
    matrixCommand: matrixCommandOf(job),
  };
}

/**
 * Load `name` from the script at `path`. `version` is added to the module's
 * URL, so code a later round changed is loaded again instead of reused from
 * the module cache. (The script's own imports are cached as usual.)
 */
export async function loadPortRun(path: string, name: string, version: string): Promise<FulfilOrder> {
  const url = `${pathToFileURL(path).href}?version=${encodeURIComponent(version)}`;
  const loaded: Record<string, unknown> = await import(url);
  const run = loaded[name];
  if (typeof run !== "function") {
    throw new TypeError(`${path} exports no function ${name}`);
  }
  return run as FulfilOrder;
}

/**
 * The crash job for an operable job's code on a branch checked out at
 * `worktree`: each cell runs the branch's script as a child process, and the
 * restart path runs the branch's export in this process.
 */
export function branchCrashJob(job: CrewJob, worktree: string, version: string): CrashJob {
  const port = job.port;
  if (port === undefined) {
    throw new RangeError(`${job.id} has no code to run from a branch`);
  }
  const script = join(worktree, port.script);
  return {
    name: job.id,
    command: (run) => ({ args: [script], env: durableJobEnv(run) }),
    restart: async (run) => {
      const fulfil = await loadPortRun(script, port.run, version);
      run.log(durableOutcomeLogEntry(port.actor, await fulfil(restartContext(run), run.orderId)));
    },
  };
}
