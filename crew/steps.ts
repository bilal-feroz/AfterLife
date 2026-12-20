// The night's six steps, wired to the modules that do the work. Each returns
// a StepOutput: a line for the log, and the data later steps read.
//
// Every step runs at least once and may run again after a kill, so each is
// safe to repeat:
// - sweep only reads, then writes the manifest (temp file, then rename);
// - resurrect queues by `<orderId>:<night>`, so a repeated queueing is refused,
//   and a drained job is not handed out again;
// - the scheduler's sweep cycle appends one line per run to
//   `morning/resurrect-cycles-<night>.jsonl`; a cycle run again after a kill
//   adds a line that finds nothing left to resurrect;
// - probe reuses tonight's matrix when it is already written, and otherwise
//   runs every cell again on fresh services and fresh cell folders;
// - operate and gate keep their own state and look before every effect;
// - report posts to Discord at most once per night it has a record of.

import { mkdirSync, rmSync } from "node:fs";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { JsonObject, ModelProvider } from "@future-agi/omega-core";
import { CRASH_POINTS, type CrashPointName } from "../chaos/crashpoints.ts";
import type { CrashJob } from "../chaos/harness.ts";
import { matrixCliConfigFromEnv } from "../chaos/matrix-cli.ts";
import { runMatrix, type MatrixRow } from "../chaos/matrix.ts";
import { connectRetryPolicyFromEnv, type ConnectRetryPolicy } from "../services/kit/connect-retry.ts";
import { logLine, type Logger } from "../services/kit/http.ts";
import { ensureParentDir, type Env } from "../services/kit/service.ts";
import { startAllServices, type ServiceUrls } from "../services/start-all.ts";
import { createServiceClients } from "../shop/clients.ts";
import { openShopDb } from "../shop/db.ts";
import { now as shopNow } from "../shop/clock.ts";
import { checkManifest, checkMatrix, factDirs, gatherFacts, purgatoryOf, type CycleRecord, type ResurrectionFacts } from "./clerk/facts.ts";
import { writeMorningReport } from "./clerk/report.ts";
import { requireNight, writeManifest, type Manifest } from "./coroner/manifest.ts";
import { CORONER_CLASSES, dollars } from "./coroner/rules.ts";
import { stuckAfterMs, sweep } from "./coroner/sweep.ts";
import { gate, type GateResult, type RunMatrix } from "./gatekeeper/gate.ts";
import {
  branchCrashJob,
  choosePatient,
  couldNotRunCount,
  crewJobNamed,
  redCount,
  surgeonJob,
  surgeonTriage,
  type CrewJob,
} from "./jobs.ts";
import { gateRecordsDir, handsFor, handsRepo, modeOf, type Hands, type NightMode } from "./keyless.ts";
import { nightStateDir, type NightPorts, type StepOutput } from "./night.ts";
import { drain, drainConfigFromEnv } from "./resurrector/drain.ts";
import { openResurrectorQueue, queueManifest } from "./resurrector/queue.ts";
import { nightAtMsFromEnv } from "./night-window.ts";
import { appendCycleRecord, resurrectionFactsOf, writeResurrectionFacts, type RecordedResurrection } from "./resurrector/summary.ts";
import { operate, type Operation } from "./surgeon/operate.ts";

/** Where the crew leaves its files for the morning. */
export const MORNING_DIR = "morning";

/** Everything the steps need, read once from the environment. */
export type NightConfig = {
  /** The crew's root: `morning/`, `runs/` and `.afterlife/` live here. */
  root: string;
  env: Env;
  mode: NightMode;
  shopDb: string;
  urls: ServiceUrls;
  durableDir: string;
  queuePath: string;
  retryInMs: number;
  /** How long an order must sit in PROCESSING before the Coroner counts it as stuck. */
  stuckAfterMs: number;
  morningDir: string;
  matrixJobs: readonly CrashJob[];
  matrixPoints: readonly CrashPointName[];
  /** Gets the modules' own JSON log lines. */
  log: Logger;
  /**
   * How the crew's service clients try a call again after a dropped connection
   * (CREW_CONNECT_RETRIES). Unset: one try per call.
   */
  connectRetry?: ConnectRetryPolicy;
  /** Explains the Coroner's decisions. Default: the Coroner's own (coronerModel). */
  coronerModel?: ModelProvider;
  /** The Night Clerk's voice; null skips it. Default: the Clerk's own (MORNING_REPORT_VOICE, clerkModel). */
  clerkModel?: ModelProvider | null;
};

/**
 * The night's settings: AFTERLIFE_LIVE, the shop's and the Resurrector's
 * (SHOP_DB, the service URLs, DURABLE_DIR, RESURRECTOR_QUEUE,
 * RESURRECTOR_RETRY_MS), CORONER_STUCK_AFTER_MS (else the Coroner's
 * DEFAULT_STUCK_AFTER_MS), the matrix's (MATRIX_JOBS, MATRIX_POINTS) and
 * CREW_CONNECT_RETRIES (default 3), which the sweep's and the Resurrector's
 * service clients follow. Relative paths are taken from `root`.
 */
export function nightConfigFromEnv(env: Env, root: string, log: Logger = logLine): NightConfig {
  const shop = drainConfigFromEnv(env);
  const matrix = matrixCliConfigFromEnv(env);
  return {
    root,
    env,
    mode: modeOf(env),
    shopDb: resolve(root, shop.dbPath),
    urls: shop.urls,
    durableDir: resolve(root, shop.dir),
    queuePath: resolve(root, shop.queuePath),
    retryInMs: shop.retryInMs,
    stuckAfterMs: stuckAfterMs(env),
    morningDir: join(root, MORNING_DIR),
    matrixJobs: matrix.jobs,
    matrixPoints: matrix.points,
    log,
    connectRetry: connectRetryPolicyFromEnv(env, log),
  };
}

// ---------------------------------------------------------------------------
// Small helpers

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

async function readJsonFile(path: string): Promise<unknown> {
  return JSON.parse(await readFile(path, "utf8"));
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  const temp = `${path}.${process.pid}.tmp`;
  await writeFile(temp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temp, path);
}

/** The manifest at `path`, checked to be tonight's. */
export async function readManifestFile(path: string, night: string): Promise<Manifest> {
  const checked = checkManifest(await readJsonFile(path), night);
  if (!checked.ok) {
    throw new TypeError(`${path}: ${checked.reason}`);
  }
  return checked.value;
}

/** The crash matrix rows at `path`. */
export async function readMatrixFile(path: string): Promise<MatrixRow[]> {
  const checked = checkMatrix(await readJsonFile(path));
  if (!checked.ok) {
    throw new TypeError(`${path}: ${checked.reason}`);
  }
  return checked.value;
}

/** Tonight's crash matrix in `dir`: `matrix-<night>.json`, which the Night Clerk reads. */
export function matrixPath(dir: string, night: string): string {
  return join(dir, `matrix-${requireNight(night)}.json`);
}

// ---------------------------------------------------------------------------
// Coroner: sweep

/** The sweep's log line: how many orders the manifest holds, by class. */
export function sweepSummary(manifest: Pick<Manifest, "entries" | "counts">): string {
  if (manifest.entries.length === 0) {
    return "swept the shop: no order is stuck";
  }
  const counts = CORONER_CLASSES.filter((name) => manifest.counts[name] > 0)
    .map((name) => `${name} ${manifest.counts[name]}`)
    .join(", ");
  return `swept the shop: ${plural(manifest.entries.length, "order")} in the Recovery Manifest (${counts})`;
}

/**
 * Sweep the shop and write the Recovery Manifest to `morning/`. Only reads the
 * shop and the services. The output carries `stuckAfterMs`, the Coroner's
 * threshold, so the sweep's log line tells the Night Clerk when an order
 * counts as stuck.
 */
export async function sweepStep(config: NightConfig, night: string): Promise<StepOutput> {
  ensureParentDir(config.shopDb);
  const db = openShopDb(config.shopDb);
  try {
    const manifest = await sweep({
      db,
      clients: createServiceClients(config.urls, { connectRetry: config.connectRetry }),
      night,
      olderThanMs: config.stuckAfterMs,
      model: config.coronerModel,
      log: config.log,
    });
    const paths = await writeManifest(config.morningDir, manifest);
    return {
      summary: sweepSummary(manifest),
      manifest: paths.json,
      markdown: paths.markdown,
      entries: manifest.entries.length,
      counts: { ...manifest.counts },
      stuckAfterMs: config.stuckAfterMs,
    };
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------
// Resurrector: resurrect

/** The Resurrector's log line. */
export function resurrectSummary(facts: ResurrectionFacts): string {
  const classes = Object.entries(facts.byClass).map(([name, count]) => `${name} ${count}`);
  const brought = `resurrected ${plural(facts.resurrected, "order")}${classes.length === 0 ? "" : ` (${classes.join(", ")})`}`;
  const rest = `skipped ${facts.skipped}, failed ${facts.failed}, dead-lettered ${facts.deadLettered}`;
  return `${brought}; ${rest}; ${dollars(facts.moneyProtectedCents)} of duplicate charges avoided`;
}

/** What one resurrection did: the manifest it worked from, the Night Clerk's summary of the drain, and what it queued. */
type Resurrection = { manifest: Manifest; facts: RecordedResurrection; queued: number; alreadyQueued: number };

/** Queue every entry of the manifest at `manifestPath` and drain the queue. */
async function resurrectFrom(config: NightConfig, night: string, manifestPath: string): Promise<Resurrection> {
  const manifest = await readManifestFile(manifestPath, night);
  ensureParentDir(config.shopDb);
  const db = openShopDb(config.shopDb);
  const queue = openResurrectorQueue(config.queuePath);
  try {
    const queued = queueManifest(queue, manifest);
    const summary = await drain({
      db,
      clients: createServiceClients(config.urls, { connectRetry: config.connectRetry }),
      dir: config.durableDir,
      queue,
      retryInMs: config.retryInMs,
      log: config.log,
    });
    return {
      manifest,
      facts: resurrectionFactsOf(summary),
      queued: queued.queued.length,
      alreadyQueued: queued.alreadyQueued.length,
    };
  } finally {
    queue.close?.();
    db.close();
  }
}

/**
 * Queue every entry of the manifest at `manifestPath` and drain the queue,
 * then write `morning/resurrect-<night>.json` for the Night Clerk.
 */
export async function resurrectStep(config: NightConfig, night: string, manifestPath: string): Promise<StepOutput> {
  const done = await resurrectFrom(config, night, manifestPath);
  const path = await writeResurrectionFacts(config.morningDir, night, done.facts);
  return {
    summary: resurrectSummary(done.facts),
    facts: path,
    queued: done.queued,
    alreadyQueued: done.alreadyQueued,
    ...done.facts,
  };
}

// ---------------------------------------------------------------------------
// Chaos Lab: probe

function jobsOf(rows: readonly MatrixRow[]): string[] {
  return [...new Set(rows.map((row) => row.job))];
}

/** Red cells per job (cells that ran and broke an invariant), jobs in the order the matrix names them. */
export function redByJob(rows: readonly MatrixRow[]): Record<string, number> {
  return Object.fromEntries(jobsOf(rows).map((job) => [job, redCount(rows, job)]));
}

/** Cells per job that could not run, jobs in the order the matrix names them. */
export function couldNotRunByJob(rows: readonly MatrixRow[]): Record<string, number> {
  return Object.fromEntries(jobsOf(rows).map((job) => [job, couldNotRunCount(rows, job)]));
}

/** One job in the Chaos Lab's line: `legacy red at 6 crash points and 1 could not run`, `afterlife-omega green`. */
function probeJobText(job: string, red: number, notRun: number): string {
  const verdict = red === 0 ? `${job} green` : `${job} red at ${plural(red, "crash point")}`;
  return notRun === 0 ? verdict : `${verdict} and ${notRun} could not run`;
}

/** The Chaos Lab's log line: how many cells, where each job is red, and how many of its cells could not run. */
export function probeSummary(rows: readonly MatrixRow[]): string {
  const notRun = couldNotRunByJob(rows);
  const jobs = Object.entries(redByJob(rows)).map(([job, red]) => probeJobText(job, red, notRun[job] ?? 0));
  return `ran ${plural(rows.length, "crash cell")}${jobs.length === 0 ? "" : `: ${jobs.join(", ")}`}`;
}

/**
 * Run `jobs` at `points` against fresh services, with every cell's database
 * in `dir`, which is emptied first: a cell left by a killed run must not hold
 * an order the new run inserts again.
 */
export async function runMatrixIn(
  dir: string,
  jobs: readonly CrashJob[],
  points: readonly CrashPointName[],
  log: Logger,
): Promise<MatrixRow[]> {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  mkdirSync(dir, { recursive: true });
  const services = await startAllServices({ basePort: 0, dataDir: join(dir, "services") }, log);
  try {
    return await runMatrix({ jobs, points, services: services.urls, dir: join(dir, "cells"), log });
  } finally {
    await services.close();
  }
}

async function writtenMatrix(path: string): Promise<MatrixRow[] | undefined> {
  try {
    return await readMatrixFile(path);
  } catch {
    // Not written yet, or not whole: the matrix runs.
    return undefined;
  }
}

/** Kill every job at every crash point and write `morning/matrix-<night>.json`; tonight's matrix, once written, is reused. */
export async function probeStep(config: NightConfig, night: string): Promise<StepOutput> {
  const path = matrixPath(config.morningDir, night);
  let rows = await writtenMatrix(path);
  const reused = rows !== undefined;
  if (rows === undefined) {
    const dir = join(nightStateDir(config.root, night), "matrix");
    rows = await runMatrixIn(dir, config.matrixJobs, config.matrixPoints, config.log);
    await mkdir(config.morningDir, { recursive: true });
    await writeJsonAtomic(path, rows);
  }
  return {
    summary: probeSummary(rows),
    matrix: path,
    cells: rows.length,
    reused,
    red: redByJob(rows),
    couldNotRun: couldNotRunByJob(rows),
  };
}

// ---------------------------------------------------------------------------
// Surgeon: operate

/** The Surgeon's log line. */
export function operateSummary(job: string, red: number, operation: Pick<Operation, "branch" | "prNumber" | "outcome">): string {
  const handed = `handed ${job} (red at ${plural(red, "crash point")}) to Tirion, who ended ${operation.outcome.status}`;
  return operation.prNumber === null
    ? `${handed}; it changed nothing, so no pull request was opened`
    : `${handed}; opened pull request #${operation.prNumber} from ${operation.branch}`;
}

/**
 * Operate on the operable job with the most red cells in the matrix at
 * `matrix`. With none, the operation is skipped, with the reason.
 */
export async function operateStep(
  config: NightConfig,
  night: string,
  matrix: string,
  hands: () => Promise<Hands>,
): Promise<StepOutput> {
  const rows = await readMatrixFile(matrix);
  const choice = choosePatient(rows);
  // What the Surgeon decided about every job, and why: the Morning Report says why a red job was left alone.
  const triage = surgeonTriage(rows);
  if (choice.status === "none") {
    return { summary: `skipped: ${choice.reason}`, status: "skipped", reason: choice.reason, matrix, triage };
  }
  const crew = await hands();
  const operation = await operate(
    { night, job: surgeonJob(choice.job, rows), repo: crew.repo },
    { env: crew.env, pullRequests: crew.pullRequests, log: config.log },
  );
  return {
    summary: operateSummary(choice.job.id, choice.red, operation),
    status: "operated",
    job: choice.job.id,
    red: choice.red,
    matrix,
    branch: operation.branch,
    prNumber: operation.prNumber,
    sessionId: operation.sessionId,
    outcome: operation.outcome.status,
    costUsd: operation.costUsd,
    costLabel: `Tirion, the Surgeon on ${choice.job.id}`,
    triage,
  };
}

// ---------------------------------------------------------------------------
// Gatekeeper: gate

export type GatePlan =
  | { status: "skip"; reason: string }
  | { status: "gate"; pr: number; sessionId: string; job: string; matrix: string };

/** What the Gatekeeper does with the operate step's output: judge its pull request, or skip, saying why. */
export function gatePlanOf(operation: JsonObject): GatePlan {
  if (operation.status === "skipped") {
    return { status: "skip", reason: `the Surgeon did not operate: ${String(operation.reason ?? "no reason given")}` };
  }
  const { prNumber, sessionId, job, matrix, outcome } = operation;
  if (operation.status === "operated" && prNumber === null) {
    return { status: "skip", reason: `the Surgeon opened no pull request: Tirion ended ${String(outcome)} and changed nothing` };
  }
  if (
    operation.status !== "operated" ||
    typeof prNumber !== "number" ||
    !Number.isInteger(prNumber) ||
    prNumber <= 0 ||
    typeof sessionId !== "string" ||
    typeof job !== "string" ||
    typeof matrix !== "string"
  ) {
    throw new TypeError(`the operate step's output is not an operation: ${JSON.stringify(operation)}`);
  }
  return { status: "gate", pr: prNumber, sessionId, job, matrix };
}

/** The crash points `job` was probed at tonight, in crash-point order; `fallback` when it has no rows. */
export function pointsOf(rows: readonly MatrixRow[], job: string, fallback: readonly CrashPointName[]): CrashPointName[] {
  const points = CRASH_POINTS.filter((point) => rows.some((row) => row.job === job && row.point === point));
  return points.length > 0 ? points : [...fallback];
}

/** The Gatekeeper's matrix re-run: the operated job's cells, run from the branch's code, on fresh services. */
export function branchMatrix(config: NightConfig, night: string, job: CrewJob, rows: readonly MatrixRow[]): RunMatrix {
  const points = pointsOf(rows, job.id, config.matrixPoints);
  const dir = join(nightStateDir(config.root, night), "gate-matrix");
  let runs = 0;
  return async (_job, branch, worktree) => {
    runs += 1;
    const crashJob = branchCrashJob(job, worktree, `${branch}-${runs}-${Date.now()}`);
    return runMatrixIn(dir, [crashJob], points, config.log);
  };
}

/**
 * The Gatekeeper's log line: how the pull request ended and why, CI included,
 * then each earlier round's verdict, such as `red in round 1: CI failed (test: 1
 * failing test), quality gate OK, crash matrix green, no blocking new issues`.
 */
export function gateSummary(
  result: Pick<GateResult, "status" | "pr" | "round" | "reason"> & { verdicts?: readonly string[] },
): string {
  const final = `pull request #${result.pr} ${result.status} in round ${result.round}: ${result.reason}`;
  const earlier = (result.verdicts ?? []).slice(0, -1);
  return earlier.length === 0 ? final : `${final}; before that, ${earlier.join("; ")}`;
}

/**
 * Judge the Surgeon's pull request, or skip, saying why, when there is none.
 * The crash matrix is re-run with `runMatrix`, by default branchMatrix.
 */
export async function gateStep(
  config: NightConfig,
  night: string,
  operation: JsonObject,
  hands: () => Promise<Hands>,
  runMatrix?: RunMatrix,
): Promise<StepOutput> {
  const plan = gatePlanOf(operation);
  if (plan.status === "skip") {
    return { summary: `skipped: ${plan.reason}`, status: "skipped", reason: plan.reason };
  }
  const rows = await readMatrixFile(plan.matrix);
  const job = crewJobNamed(plan.job);
  const crew = await hands();
  const sonar = await crew.sonar();
  try {
    const result = await gate(
      { night, pr: plan.pr, sessionId: plan.sessionId, job: surgeonJob(job, rows), repo: crew.repo },
      {
        runMatrix: runMatrix ?? branchMatrix(config, night, job, rows),
        env: sonar.env,
        github: crew.github,
        ci: crew.ci,
        log: config.log,
      },
    );
    return {
      summary: gateSummary(result),
      status: result.status,
      round: result.round,
      reason: result.reason,
      ci: result.ci,
      verdicts: result.verdicts,
      pr: result.pr,
      branch: result.branch,
      rounds: result.rounds,
      record: result.record,
    };
  } finally {
    await sonar.close();
  }
}

// ---------------------------------------------------------------------------
// Night Clerk: report

/**
 * Gather the night's facts and write the Morning Report. The Gatekeeper's
 * records are read from the repository it worked in; its folder is made
 * first, so a night without a pull request reads as one with no records.
 */
export async function reportStep(config: NightConfig, night: string): Promise<StepOutput> {
  const gateDir = gateRecordsDir(handsRepo(config.mode, config.root, night));
  mkdirSync(gateDir, { recursive: true });
  const dirs = { ...factDirs(config.root), morning: config.morningDir, gate: gateDir };
  const facts = await gatherFacts(night, dirs, nightAtMsFromEnv(config.env));
  const report = await writeMorningReport(night, facts, {
    dir: config.morningDir,
    env: config.env,
    model: config.clerkModel,
    log: config.log,
    connectRetry: config.connectRetry,
  });
  const posted = report.discord.status === "posted" ? "; posted the short version to Discord" : "";
  return {
    summary: `wrote the Morning Report to ${relative(config.root, report.paths.markdown)}${posted}`,
    markdown: report.paths.markdown,
    html: report.paths.html,
    discord: report.discord.status,
    wentWrong: facts.wentWrong.length,
  };
}

// ---------------------------------------------------------------------------
// All six

export type HandsFactory = (night: string) => Promise<Hands>;

/** The night's six steps, wired to the real modules; the hands are made only when the Surgeon or the Gatekeeper needs them. */
export function nightPorts(
  config: NightConfig,
  hands: HandsFactory = (night) => handsFor(config.mode, config.root, config.env, night),
): NightPorts {
  return {
    sweep: (night) => sweepStep(config, night),
    resurrect: (night, manifest) => resurrectStep(config, night, manifest),
    probe: (night) => probeStep(config, night),
    operate: (night, matrix) => operateStep(config, night, matrix, () => hands(night)),
    gate: (night, operation) => gateStep(config, night, operation, () => hands(night)),
    report: (night) => reportStep(config, night),
  };
}

/**
 * The scheduler's sweep-and-resurrect cycle: a sweep, then a drain of what it
 * found, recorded as one line of `morning/resurrect-cycles-<night>.jsonl`
 * with the orders its sweep left for a person, so the Morning Report counts
 * every cycle of the shift and loses none of its quarantines. The night's own
 * `resurrect-<night>.json` is left to the night's resurrect step.
 */
export async function sweepCycle(
  config: NightConfig,
  night: string,
  now: () => string = shopNow,
): Promise<{ sweep: StepOutput; resurrect: StepOutput }> {
  const swept = await sweepStep(config, night);
  const manifest = swept.manifest;
  if (typeof manifest !== "string") {
    throw new TypeError("the sweep wrote no manifest");
  }
  const done = await resurrectFrom(config, night, manifest);
  const record: CycleRecord = { at: now(), ...done.facts, purgatory: purgatoryOf(done.manifest) };
  const path = await appendCycleRecord(config.morningDir, night, record);
  return {
    sweep: swept,
    resurrect: {
      summary: resurrectSummary(done.facts),
      cycles: path,
      queued: done.queued,
      alreadyQueued: done.alreadyQueued,
      ...done.facts,
      purgatory: record.purgatory.length,
    },
  };
}
