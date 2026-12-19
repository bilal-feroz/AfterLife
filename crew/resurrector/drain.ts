// Drains the Resurrector's queue: leases each recovery job, runs resurrect on
// it, settles the job, and returns a summary: resurrected, skipped, failed,
// dead-lettered, and the money protected, `duplicateChargesAvoidedCents`: the
// charges the legacy restart path would have made again, which the
// Resurrector reused instead. Run it with `node crew/resurrector/drain.ts`;
// settings come from the environment (see drainConfigFromEnv).
//
// How each job settles:
// - it acted and the order ended DONE or FAILED (compensated): complete, so
//   its key stays taken and no sweep can queue the order again tonight;
// - it was skipped, or a newer fence stopped it: a non-retryable failure,
//   which is how Omega's queue frees a key. Nothing was done, so nothing can
//   be doubled, and the next sweep may queue the order with fresh evidence
//   (WAIT_RECHECK means exactly that);
// - it threw or left the order PROCESSING: a retryable failure, retried after
//   `retryInMs`; the third failure dead-letters it and it is reported as
//   quarantined.

import type { DatabaseSync } from "node:sqlite";
import type { LeasedWork, WorkQueue, WorkQueueItem } from "@future-agi/omega-core";
import type { CrashpointHooks } from "../../chaos/crashpoints.ts";
import { connectRetryPolicyFromEnv } from "../../services/kit/connect-retry.ts";
import { errorMessage, logLine, type Logger } from "../../services/kit/http.ts";
import { ensureParentDir, isMainModule, readInteger, readText, type Env } from "../../services/kit/service.ts";
import type { ServiceUrls } from "../../services/start-all.ts";
import { createServiceClients, type ServiceClients } from "../../shop/clients.ts";
import { openShopDb, type OrderStatus } from "../../shop/db.ts";
import { DURABLE_DIR_ENV, durableDirFor } from "../../shop/jobs/durable/kit.ts";
import { DEFAULT_SHOP_DB, serviceUrlsFromEnv } from "../../shop/worker.ts";
import type { CoronerClass } from "../coroner/rules.ts";
import { openResurrectorQueue, orderIdOf, readJob, RESURRECT_JOB_KIND, resurrectorQueuePath } from "./queue.ts";
import { RESURRECTOR_ACTOR } from "../actors.ts";
import { resurrect, type Resurrection } from "./resurrect.ts";

/** The variable naming the queue file. Defaults to `resurrector/queue.jsonl` next to the shop database. */
export const RESURRECTOR_QUEUE_ENV = "RESURRECTOR_QUEUE";

/** The variable naming how long a failed job waits before it is retried. */
export const RESURRECTOR_RETRY_ENV = "RESURRECTOR_RETRY_MS";

/** A failed job waits this long, so a service that is down gets a chance to come back. */
export const DEFAULT_RETRY_MS = 60_000;

/** The worker id a drain leases under. */
export const DRAIN_WORKER_ID = "resurrector-drain";

export type JobOutcome = "resurrected" | "compensated" | "skipped" | "fenced_out" | "failed" | "quarantined";

/** What one run of one job came to. */
export type JobReport = {
  orderId: string;
  class?: CoronerClass;
  outcome: JobOutcome;
  /** Failed attempts the queue has counted for the job, this one included. */
  attempts: number;
  status?: OrderStatus;
  reason?: string;
  error?: string;
  /** The charges the legacy restart path would have made again, which the Resurrector reused instead. */
  duplicateChargesAvoided: number;
  /** Those charges in cents. */
  duplicateChargesAvoidedCents: number;
};

export type DrainSummary = {
  /** One per run: a job retried in the same drain has a report per try. */
  runs: number;
  resurrected: number;
  compensated: number;
  skipped: number;
  fencedOut: number;
  /** Runs that failed and will be retried. */
  failed: number;
  /** Jobs that failed three times, reported as quarantined. */
  deadLettered: number;
  quarantined: string[];
  /** The charges the legacy restart path would have made again, which the Resurrector reused instead. */
  duplicateChargesAvoided: number;
  /**
   * Those charges in cents: the money protected, as the Morning Report prints
   * it. Not a refund and not a guess: each is a charge that was already made,
   * which the old fix (requeue the order and run the whole job) would have
   * made a second time.
   */
  duplicateChargesAvoidedCents: number;
  reports: JobReport[];
};

export type DrainOptions = {
  db: DatabaseSync;
  clients: ServiceClients;
  /** Where the saga's journal is kept. */
  dir: string;
  queue: WorkQueue;
  /** Defaults to DEFAULT_RETRY_MS. */
  retryInMs?: number;
  /** The crash plan's source and pause behaviour, for the saga. Defaults to the process's. */
  crash?: CrashpointHooks;
  /** Stops the drain before its next job. */
  signal?: AbortSignal;
  /** Gets one JSON line per event. Defaults to stdout. */
  log?: Logger;
};

/** A drain's settings when it runs as a script. */
export type DrainConfig = { dbPath: string; urls: ServiceUrls; dir: string; queuePath: string; retryInMs: number };

type Settled = Omit<JobReport, "attempts">;

const NOTHING_SAVED = { duplicateChargesAvoided: 0, duplicateChargesAvoidedCents: 0 };

function outcomeOf(result: Resurrection): JobOutcome {
  if (result.skipped) {
    return "skipped";
  }
  if (result.staleFence) {
    return "fenced_out";
  }
  if (result.status === "DONE") {
    return "resurrected";
  }
  return result.status === "FAILED" ? "compensated" : "failed";
}

function settledReport(result: Resurrection): Settled {
  const base = { orderId: result.orderId, class: result.class, outcome: outcomeOf(result) };
  if (result.skipped) {
    return { ...base, reason: result.reason, ...NOTHING_SAVED };
  }
  return {
    ...base,
    status: result.status,
    ...(result.error === undefined ? {} : { error: result.error }),
    duplicateChargesAvoided: result.duplicateChargesAvoided,
    duplicateChargesAvoidedCents: result.duplicateChargesAvoidedCents,
  };
}

/** Fail the job retryably; a job past its retries is dead-lettered. Returns the item as settled. */
function retryLater(queue: WorkQueue, leased: LeasedWork, error: string, retryInMs: number): WorkQueueItem {
  return queue.fail(leased.leaseId, error, { retryable: true, retryInMs });
}

/** Settle the job as its report says, and return the report with the queue's attempt count. */
function settle(queue: WorkQueue, leased: LeasedWork, settled: Settled, retryInMs: number): JobReport {
  const { leaseId } = leased;
  if (settled.outcome === "resurrected" || settled.outcome === "compensated") {
    const item = queue.complete(leaseId, { result: { outcome: settled.outcome, status: settled.status ?? null } });
    return { ...settled, attempts: item.attempts };
  }
  if (settled.outcome === "skipped" || settled.outcome === "fenced_out") {
    const why = `${settled.outcome}: ${settled.reason ?? settled.error ?? "nothing to do"}`;
    const item = queue.fail(leaseId, why, { retryable: false });
    return { ...settled, attempts: item.attempts };
  }
  const item = retryLater(queue, leased, settled.error ?? "the order is still PROCESSING", retryInMs);
  return { ...settled, outcome: item.state === "dead" ? "quarantined" : "failed", attempts: item.attempts };
}

function failedRun(leased: LeasedWork, error: string): Settled {
  return { orderId: orderIdOf(leased.item), outcome: "failed", error, ...NOTHING_SAVED };
}

async function runJob(leased: LeasedWork, options: DrainOptions, retryInMs: number): Promise<Settled> {
  try {
    const { night, entry } = readJob(leased.item.payload);
    const result = await resurrect(entry, {
      db: options.db,
      clients: options.clients,
      dir: options.dir,
      night,
      ...(options.crash === undefined ? {} : { crash: options.crash }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    return settledReport(result);
  } catch (error) {
    return failedRun(leased, errorMessage(error));
  }
}

/** A job a killed drain left behind, dead-lettered when its lease expired for the third time. */
function expiredReport(item: WorkQueueItem): JobReport {
  return {
    orderId: orderIdOf(item),
    outcome: "quarantined",
    attempts: item.attempts,
    error: item.lastError ?? "its lease expired",
    ...NOTHING_SAVED,
  };
}

function count(reports: readonly JobReport[], outcome: JobOutcome): number {
  return reports.filter((report) => report.outcome === outcome).length;
}

/** The summary of a drain's reports. */
export function summarize(reports: readonly JobReport[]): DrainSummary {
  const quarantined = reports.filter((report) => report.outcome === "quarantined").map((report) => report.orderId);
  return {
    runs: reports.length,
    resurrected: count(reports, "resurrected"),
    compensated: count(reports, "compensated"),
    skipped: count(reports, "skipped"),
    fencedOut: count(reports, "fenced_out"),
    failed: count(reports, "failed"),
    deadLettered: quarantined.length,
    quarantined,
    duplicateChargesAvoided: reports.reduce((sum, report) => sum + report.duplicateChargesAvoided, 0),
    duplicateChargesAvoidedCents: reports.reduce((sum, report) => sum + report.duplicateChargesAvoidedCents, 0),
    reports: [...reports],
  };
}

/**
 * Run every recovery job the queue can hand out now, one at a time, until
 * none is left or `signal` aborts, and return the summary. Jobs left leased
 * by a drain that died come back once their lease expires; one that expired
 * for the third time is reported as quarantined.
 */
export async function drain(options: DrainOptions): Promise<DrainSummary> {
  const log = options.log ?? logLine;
  const retryInMs = options.retryInMs ?? DEFAULT_RETRY_MS;
  const { queue } = options;
  const reports = queue
    .expireLeases()
    .filter((item) => item.state === "dead")
    .map(expiredReport);
  while (options.signal?.aborted !== true) {
    const leased = queue.lease(DRAIN_WORKER_ID, { kind: RESURRECT_JOB_KIND });
    if (leased === undefined) {
      break;
    }
    const report = settle(queue, leased, await runJob(leased, options, retryInMs), retryInMs);
    log({ service: RESURRECTOR_ACTOR, event: "job_settled", order_id: report.orderId, outcome: report.outcome });
    reports.push(report);
  }
  const summary = summarize(reports);
  const { reports: _reports, ...counts } = summary;
  log({ service: RESURRECTOR_ACTOR, event: "drain_finished", ...counts });
  return summary;
}

/**
 * Settings from `SHOP_DB`, the service URL variables, `DURABLE_DIR` (default
 * `durable/` next to the shop database), `RESURRECTOR_QUEUE` and
 * `RESURRECTOR_RETRY_MS`.
 */
export function drainConfigFromEnv(env: Env): DrainConfig {
  const dbPath = readText(env, "SHOP_DB", DEFAULT_SHOP_DB);
  return {
    dbPath,
    urls: serviceUrlsFromEnv(env),
    dir: readText(env, DURABLE_DIR_ENV, durableDirFor(dbPath)),
    queuePath: readText(env, RESURRECTOR_QUEUE_ENV, resurrectorQueuePath(dbPath)),
    retryInMs: readInteger(env, RESURRECTOR_RETRY_ENV, DEFAULT_RETRY_MS),
  };
}

/**
 * Open the shop database and the queue the environment names, drain once, and
 * close both. The service clients try a call again after a dropped connection,
 * as CREW_CONNECT_RETRIES says (services/kit/connect-retry.ts).
 */
export async function drainFromEnv(env: Env, log: Logger): Promise<DrainSummary> {
  const config = drainConfigFromEnv(env);
  // Read before anything opens, so a bad setting stops the drain at once.
  const connectRetry = connectRetryPolicyFromEnv(env, log);
  ensureParentDir(config.dbPath);
  const db = openShopDb(config.dbPath);
  const queue = openResurrectorQueue(config.queuePath);
  try {
    return await drain({
      db,
      clients: createServiceClients(config.urls, { connectRetry }),
      dir: config.dir,
      queue,
      retryInMs: config.retryInMs,
      log,
    });
  } finally {
    queue.close?.();
    db.close();
  }
}

if (isMainModule(import.meta.url)) {
  await drainFromEnv(process.env, logLine);
}
