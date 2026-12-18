// The jobs the chaos harness knows how to run, kill and restart.

import { fileURLToPath } from "node:url";
import type { Env } from "../services/kit/service.ts";
import type { LegacyFlags } from "../shop/jobs/legacy/fulfil-order.ts";
import { retryStuckOrders } from "../shop/jobs/legacy/retry-stuck.ts";
import { runLegacyWorker } from "../shop/worker.ts";
import type { CrashJob, JobRun } from "./harness.ts";

/** The legacy worker's script, which runs the legacy job. */
export const LEGACY_WORKER_SCRIPT = fileURLToPath(new URL("../shop/worker.ts", import.meta.url));

const LEGACY_FLAGS: LegacyFlags = { tagCharges: true };

/** Settings for `node shop/worker.ts`: this run's database and services, one pass, tagged charges. */
export function legacyWorkerEnv(run: JobRun): Env {
  return {
    SHOP_DB: run.dbPath,
    PAYMENTS_URL: run.services.payments,
    INVENTORY_URL: run.services.inventory,
    SHIPPING_URL: run.services.shipping,
    MAIL_URL: run.services.mail,
    WORKER_ONCE: "true",
    LEGACY_TAG_CHARGES: String(LEGACY_FLAGS.tagCharges),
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
