// The crash matrix: every job killed at every crash point through the chaos
// harness, then restarted its own way, with every invariant checked on
// what is left. Each cell runs a fresh order in its own shop database (and
// durable folder) against services shared by the whole matrix, so no cell can
// see another's orders; services key everything by order id.

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { errorMessage, type Logger } from "../services/kit/http.ts";
import type { ServiceUrls } from "../services/start-all.ts";
import { insertOrder, openShopDb, type NewOrder } from "../shop/db.ts";
import type { CrashPointName } from "./crashpoints.ts";
import { runWithCrash, type CrashJob } from "./harness.ts";
import {
  brokenInvariants,
  checkInvariants,
  liveCharges,
  liveShipments,
  type InvariantResult,
} from "./invariants.ts";
import type { Snapshot } from "./snapshot.ts";

/** The seed of every cell's crash plan unless the options name another. */
export const DEFAULT_MATRIX_SEED = 1;

/** What every cell's order buys. Only its id and customer change from cell to cell. */
export const MATRIX_ORDER = {
  sku: "SKU-LAMP",
  quantity: 2,
  amountCents: 9998,
  address: "12 St James's Square, London",
} as const;

/** One job killed at one crash point. */
export type MatrixRow = {
  job: string;
  point: CrashPointName;
  /** The invariants after the restart path ran; empty when the cell could not run. */
  invariants: InvariantResult[];
  /** The job was killed at the point and every invariant holds afterwards. */
  ok: boolean;
  /** Whether the job reached the point and was killed there. */
  killed: boolean;
  /** What the live charges beyond the first cost the customer, in cents. */
  duplicateChargeCents: number;
  /** How many live shipments there are beyond the first. */
  duplicateShipments: number;
  /** Why the cell could not run, e.g. the job never reached its crash point. */
  error?: string;
};

export type MatrixOptions = {
  jobs: readonly CrashJob[];
  points: readonly CrashPointName[];
  services: ServiceUrls;
  /** A folder to hold each cell's shop database and durable state. */
  dir: string;
  /** Defaults to DEFAULT_MATRIX_SEED. */
  seed?: number;
  /** How long each job may take to reach its crash point. Defaults to the harness's. */
  timeoutMs?: number;
  /** Gets the harness's and the restart paths' log lines. Defaults to one JSON line on stdout. */
  log?: Logger;
};

/** The cell's name, safe as a folder name: `<job>--<point>`. */
export function cellName(job: string, point: CrashPointName): string {
  return `${job.replaceAll(/[^A-Za-z0-9-]/g, "_")}--${point}`;
}

/** The cell's order: the same purchase every time, with an id and a customer of its own. */
export function cellOrder(job: string, point: CrashPointName): NewOrder {
  const name = cellName(job, point);
  return { id: `ord-${name}`, customer: `cus-${name}`, ...MATRIX_ORDER };
}

/** What the live charges beyond the first cost the customer, in cents. */
export function duplicateChargeCents(snapshot: Snapshot): number {
  return liveCharges(snapshot)
    .slice(1)
    .reduce((sum, charge) => sum + charge.amount_cents, 0);
}

/** How many live shipments there are beyond the first. */
export function duplicateShipments(snapshot: Snapshot): number {
  return Math.max(0, liveShipments(snapshot).length - 1);
}

/** Create the cell's folder and shop database holding its one PENDING order. Returns the database path. */
function prepareCell(dir: string, order: NewOrder, name: string): string {
  const cellDir = join(dir, name);
  mkdirSync(cellDir, { recursive: true });
  const dbPath = join(cellDir, "shop.db");
  const db = openShopDb(dbPath);
  try {
    insertOrder(db, order);
  } finally {
    db.close();
  }
  return dbPath;
}

function failedRow(job: string, point: CrashPointName, error: unknown): MatrixRow {
  return {
    job,
    point,
    invariants: [],
    ok: false,
    killed: false,
    duplicateChargeCents: 0,
    duplicateShipments: 0,
    error: errorMessage(error),
  };
}

/** Kill `job` at `point` on a fresh order, restart it, and check the invariants. A cell that cannot run is a red row. */
export async function runCell(options: MatrixOptions, job: CrashJob, point: CrashPointName): Promise<MatrixRow> {
  const order = cellOrder(job.name, point);
  try {
    const dbPath = prepareCell(options.dir, order, cellName(job.name, point));
    const run = await runWithCrash({
      job,
      orderId: order.id,
      plan: { jobId: job.name, point, seed: options.seed ?? DEFAULT_MATRIX_SEED },
      services: options.services,
      dbPath,
      timeoutMs: options.timeoutMs,
      log: options.log,
    });
    const invariants = checkInvariants(run.snapshot);
    return {
      job: job.name,
      point,
      invariants,
      ok: run.killed && brokenInvariants(invariants).length === 0,
      killed: run.killed,
      duplicateChargeCents: duplicateChargeCents(run.snapshot),
      duplicateShipments: duplicateShipments(run.snapshot),
    };
  } catch (error) {
    return failedRow(job.name, point, error);
  }
}

/**
 * Run every job at every crash point, one cell at a time, and return one row
 * per cell: crash points in the order given, and the jobs in order within each.
 */
export async function runMatrix(options: MatrixOptions): Promise<MatrixRow[]> {
  const rows: MatrixRow[] = [];
  for (const point of options.points) {
    for (const job of options.jobs) {
      rows.push(await runCell(options, job, point));
    }
  }
  return rows;
}

/** The crash points at which `job` is red. */
export function redPoints(rows: readonly MatrixRow[], job: string): CrashPointName[] {
  return rows.filter((row) => row.job === job && !row.ok).map((row) => row.point);
}
