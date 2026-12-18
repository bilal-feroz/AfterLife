// The Resurrector's work queue: one recovery job per manifest entry on an
// Omega work queue persisted to a JSONL file, keyed `<orderId>:<night>`, so a
// repeated sweep cannot queue an order twice in one night. Queuing is at
// least once; the key makes it safe.
//
// Omega dead-letters an item once its failed attempts exceed `maxAttempts`, so
// a job that fails three times needs `maxAttempts` 2. A killed drain counts
// too: its lease expires and that is a failed attempt.

import { dirname, join } from "node:path";
import { createWorkQueue, type JsonObject, type WorkQueue, type WorkQueueItem } from "@future-agi/omega-core";
import { isRecord } from "../../services/kit/http.ts";
import { ensureParentDir } from "../../services/kit/service.ts";
import { requireNight, type Manifest } from "../coroner/manifest.ts";
import { isCoronerClass, PROVEN_STEPS, type ConfirmedSteps } from "../coroner/rules.ts";
import type { ResurrectEntry } from "./resurrect.ts";

/** The kind of every recovery job. */
export const RESURRECT_JOB_KIND = "resurrect-order";

/** A job that fails this many times is dead-lettered and reported as quarantined. */
export const MAX_FAILURES = 3;

/** Omega's retry budget for that: it dead-letters once failed attempts exceed it. */
export const MAX_ATTEMPTS = MAX_FAILURES - 1;

/** How long a drain holds a job before another drain may take it: longer than any one recovery. */
export const DEFAULT_LEASE_MS = 5 * 60_000;

export const QUEUE_FILE = "queue.jsonl";

/** One recovery job: an entry of the manifest for `night`. */
export type ResurrectJob = { night: string; entry: ResurrectEntry };

export type QueueOptions = {
  /** Epoch-ms clock. Defaults to Date.now. */
  now?: () => number;
  /** Defaults to DEFAULT_LEASE_MS. */
  leaseMs?: number;
};

export type QueuedManifest = { queued: string[]; alreadyQueued: string[] };

/** `<orderId>:<night>`. */
export function resurrectJobKey(orderId: string, night: string): string {
  return `${orderId}:${requireNight(night)}`;
}

/** Where the queue lives by default: `resurrector/queue.jsonl` next to the shop database. */
export function resurrectorQueuePath(dbPath: string): string {
  return join(dirname(dbPath), "resurrector", QUEUE_FILE);
}

/** The queue persisted at `path`, creating its folder. Every earlier event in the file is replayed. */
export function openResurrectorQueue(path: string, options: QueueOptions = {}): WorkQueue {
  ensureParentDir(path);
  return createWorkQueue({
    filePath: path,
    leaseVisibilityMs: options.leaseMs ?? DEFAULT_LEASE_MS,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
}

/** The job's payload: the night and what resurrect needs from the entry, as plain JSON. */
export function jobPayload(night: string, entry: ResurrectEntry): JsonObject {
  const confirmedSteps: JsonObject = {};
  for (const step of PROVEN_STEPS) {
    const ids = entry.confirmedSteps[step];
    if (ids !== undefined) {
      confirmedSteps[step] = [...ids];
    }
  }
  return { night: requireNight(night), orderId: entry.orderId, class: entry.class, confirmedSteps };
}

function isIdList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((id) => typeof id === "string");
}

function readConfirmed(value: unknown): ConfirmedSteps {
  if (!isRecord(value)) {
    throw new TypeError("the job has no confirmedSteps object");
  }
  const steps: ConfirmedSteps = {};
  for (const step of PROVEN_STEPS) {
    const ids = value[step];
    if (ids === undefined) {
      continue;
    }
    if (!isIdList(ids)) {
      throw new TypeError(`the job's confirmed ${step} ids are not a list of strings`);
    }
    steps[step] = ids;
  }
  return steps;
}

/** The job a payload holds. Throws on a payload this module did not write. */
export function readJob(payload: JsonObject): ResurrectJob {
  const { night, orderId, class: decided, confirmedSteps } = payload;
  if (typeof night !== "string" || typeof orderId !== "string" || orderId === "" || !isCoronerClass(decided)) {
    throw new TypeError("the job needs a night, an order id and a Coroner class");
  }
  return {
    night: requireNight(night),
    entry: { orderId, class: decided, confirmedSteps: readConfirmed(confirmedSteps) },
  };
}

/** The order a job is for, read without trusting the payload: the order id, else the job's key. */
export function orderIdOf(item: WorkQueueItem): string {
  const { orderId } = item.payload;
  return typeof orderId === "string" && orderId !== "" ? orderId : item.idempotencyKey;
}

/**
 * Queue one recovery job per entry of the manifest, in its order. An entry
 * whose order already has a live job tonight (queued, running or done) is not
 * queued again. Returns the order ids queued now and those already queued.
 */
export function queueManifest(queue: WorkQueue, manifest: Pick<Manifest, "night" | "entries">): QueuedManifest {
  const queued: string[] = [];
  const alreadyQueued: string[] = [];
  for (const entry of manifest.entries) {
    const { deduped } = queue.enqueue({
      idempotencyKey: resurrectJobKey(entry.orderId, manifest.night),
      kind: RESURRECT_JOB_KIND,
      payload: jobPayload(manifest.night, entry),
      maxAttempts: MAX_ATTEMPTS,
    });
    (deduped ? alreadyQueued : queued).push(entry.orderId);
  }
  return { queued, alreadyQueued };
}
