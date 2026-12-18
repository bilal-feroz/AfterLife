// The jobs the chaos harness knows how to run, kill and restart.

import { fileURLToPath } from "node:url";
import type { Env } from "../services/kit/service.ts";
import { recoverOrder, SAGA_ACTOR } from "../shop/jobs/durable/fulfil-order.ts";
import { fulfilOrderNaive, NAIVE_ACTOR } from "../shop/jobs/durable/fulfil-order.naive.ts";
import {
  DURABLE_DIR_ENV,
  durableDirFor,
  durableOutcomeLogEntry,
  ORDER_ID_ENV,
  type DurableJobContext,
} from "../shop/jobs/durable/kit.ts";
import type { LegacyFlags } from "../shop/jobs/legacy/fulfil-order.ts";
import { retryStuckOrders } from "../shop/jobs/legacy/retry-stuck.ts";
import { runLegacyWorker } from "../shop/worker.ts";
import type { CrashJob, JobRun, RestartRun } from "./harness.ts";

/** The legacy worker's script, which runs the legacy job. */
export const LEGACY_WORKER_SCRIPT = fileURLToPath(new URL("../shop/worker.ts", import.meta.url));

/** The naive Omega port's script, which runs one order. */
export const NAIVE_OMEGA_SCRIPT = fileURLToPath(
  new URL("../shop/jobs/durable/fulfil-order.naive.ts", import.meta.url),
);

/** The saga Omega port's script, which runs one order. */
export const AFTERLIFE_OMEGA_SCRIPT = fileURLToPath(
  new URL("../shop/jobs/durable/fulfil-order.ts", import.meta.url),
);

const LEGACY_FLAGS: LegacyFlags = { tagCharges: true };

/** Where this run's shop database and services are, as the shop's scripts read them. */
export function shopEnv(run: Pick<JobRun, "services" | "dbPath">): Env {
  return {
    SHOP_DB: run.dbPath,
    PAYMENTS_URL: run.services.payments,
    INVENTORY_URL: run.services.inventory,
    SHIPPING_URL: run.services.shipping,
    MAIL_URL: run.services.mail,
  };
}

/** Settings for `node shop/worker.ts`: this run's database and services, one pass, tagged charges. */
export function legacyWorkerEnv(run: JobRun): Env {
  return {
    ...shopEnv(run),
    WORKER_ONCE: "true",
    LEGACY_TAG_CHARGES: String(LEGACY_FLAGS.tagCharges),
  };
}

/** Settings for a durable port's script: this run's database, services, order and durable folder. */
export function durableJobEnv(run: JobRun): Env {
  return {
    ...shopEnv(run),
    [ORDER_ID_ENV]: run.orderId,
    [DURABLE_DIR_ENV]: durableDirFor(run.dbPath),
  };
}

/**
 * The context a durable port's restart path runs with: the same durable
 * folder the killed process used, and no crash plan, so the restart never
 * pauses whatever the harness's own environment says.
 */
export function restartContext(run: RestartRun): DurableJobContext {
  return {
    db: run.db,
    clients: run.clients,
    dir: durableDirFor(run.dbPath),
    crash: { env: {} },
    log: run.log,
  };
}

/**
 * The legacy job, run by the real legacy worker. The worker takes PENDING
 * orders oldest first, so the order under test should be the only one PENDING.
 * Its restart path is the team's old one: requeue every stuck order with
 * `retryStuckOrders`, then run the worker once, which repeats the whole job.
 */
export const legacyJob: CrashJob = {
  name: "legacy",
  command: (run) => ({ args: [LEGACY_WORKER_SCRIPT], env: legacyWorkerEnv(run) }),
  restart: async ({ db, clients, log }) => {
    // The process is known to be dead, so an order is stuck however recently it was written.
    retryStuckOrders({ db }, 0);
    await runLegacyWorker({ db, clients, legacyFlags: LEGACY_FLAGS }, { pollMs: 0, once: true, log });
  },
};

/**
 * The naive Omega port. Its restart path resumes the workflow from the last
 * checkpoint on disk, so the step that was running when it died runs again.
 */
export const naiveOmegaJob: CrashJob = {
  name: "naive-omega",
  command: (run) => ({ args: [NAIVE_OMEGA_SCRIPT], env: durableJobEnv(run) }),
  restart: async (run) => {
    const outcome = await fulfilOrderNaive(restartContext(run), run.orderId);
    run.log(durableOutcomeLogEntry(NAIVE_ACTOR, outcome));
  },
};

/**
 * The saga Omega port. Its restart path plans recovery from the journal and
 * re-drives the epoch, taking over the step the dead process had started.
 */
export const afterlifeOmegaJob: CrashJob = {
  name: "afterlife-omega",
  command: (run) => ({ args: [AFTERLIFE_OMEGA_SCRIPT], env: durableJobEnv(run) }),
  restart: async (run) => {
    const outcome = await recoverOrder(restartContext(run), run.orderId);
    run.log(durableOutcomeLogEntry(SAGA_ACTOR, outcome));
  },
};

/** The crash matrix's columns, in order. */
export const MATRIX_JOBS: readonly CrashJob[] = [legacyJob, naiveOmegaJob, afterlifeOmegaJob];

/** The matrix job called `name`. Throws for a name no job has. */
export function jobNamed(name: string): CrashJob {
  const job = MATRIX_JOBS.find((candidate) => candidate.name === name);
  if (job === undefined) {
    const known = MATRIX_JOBS.map((candidate) => candidate.name).join(", ");
    throw new RangeError(`unknown job ${name}; known jobs: ${known}`);
  }
  return job;
}
