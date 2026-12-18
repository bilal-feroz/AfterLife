// The Coroner's sweep: find every order stuck in PROCESSING, read the evidence
// about each, classify it by the rules, have it explained, and return the
// Recovery Manifest. The sweep only reads: it changes no order, no audit log
// and no service. Writing the manifest is writeManifest's job.

import type { DatabaseSync } from "node:sqlite";
import type { ModelProvider } from "@future-agi/omega-core";
import { logLine, type Logger } from "../../services/kit/http.ts";
import { requireNonNegativeInteger } from "../../services/kit/service.ts";
import type { ServiceClients } from "../../shop/clients.ts";
import { now } from "../../shop/clock.ts";
import { listOrdersByStatus, type Order } from "../../shop/db.ts";
import { isStuck } from "../../shop/jobs/legacy/retry-stuck.ts";
import { describeError, gatherEvidence } from "./evidence.ts";
import { coronerModel, explain, fallbackExplanation } from "./explain.ts";
import {
  buildManifest,
  requireNight,
  summarizeEvidence,
  type Manifest,
  type ManifestDecision,
  type ManifestEntry,
} from "./manifest.ts";
import { classify } from "./rules.ts";

/** Names the Coroner in log lines. */
export const CORONER_NAME = "coroner";

export type SweepOptions = {
  db: DatabaseSync;
  clients: ServiceClients;
  /** An order is stuck once it has been PROCESSING, unchanged, for longer than this. */
  olderThanMs: number;
  /** The night the manifest is for, `YYYY-MM-DD`. Defaults to today (UTC) on the shop's clock. */
  night?: string;
  /** Explains each decision. Defaults to coronerModel(). */
  model?: ModelProvider;
  /** Defaults to `PAYMENTS_KEY_TTL_MS`, else 24 hours. */
  keyTtlMs?: number;
  /** How long one evidence read may take. */
  timeoutMs?: number;
  /** Gets one log line per order and one for the sweep. Defaults to one JSON line on stdout. */
  log?: Logger;
};

type Examination = Omit<SweepOptions, "olderThanMs" | "night" | "model"> & {
  at: string;
  model: ModelProvider;
  log: Logger;
};

/** The night an ISO time falls in: its UTC date. */
export function nightOf(at: string): string {
  return at.slice(0, 10);
}

/** PROCESSING orders last written more than `olderThanMs` before `at`, oldest first. */
export function findStuckOrders(db: DatabaseSync, olderThanMs: number, at: string): Order[] {
  requireNonNegativeInteger("olderThanMs", olderThanMs);
  return listOrdersByStatus(db, "PROCESSING").filter((order) => isStuck(order, olderThanMs, at));
}

/** The model's explanation, or the rule-based one when the model fails. Never throws. */
async function explanationFor(decision: ManifestDecision, ctx: Examination): Promise<string> {
  try {
    return await explain(decision, ctx.model);
  } catch (error) {
    ctx.log({
      service: CORONER_NAME,
      event: "explanation_failed",
      order_id: decision.orderId,
      error: describeError(error),
    });
    return fallbackExplanation(decision);
  }
}

async function examine(order: Order, ctx: Examination): Promise<ManifestEntry> {
  const evidence = await gatherEvidence(order, ctx.clients, {
    db: ctx.db,
    at: ctx.at,
    keyTtlMs: ctx.keyTtlMs,
    timeoutMs: ctx.timeoutMs,
  });
  const decided = classify(order, evidence);
  const decision: ManifestDecision = {
    orderId: order.id,
    class: decided.class,
    reasons: decided.reasons,
    confirmedSteps: decided.confirmedSteps,
    evidence: summarizeEvidence(evidence),
  };
  const explanation = await explanationFor(decision, ctx);
  ctx.log({ service: CORONER_NAME, event: "order_classified", order_id: order.id, class: decision.class });
  return { ...decision, explanation };
}

/**
 * Find the stuck orders and return their Recovery Manifest, one entry per
 * order, oldest first. Orders are examined one at a time. Changes nothing.
 */
export async function sweep(options: SweepOptions): Promise<Manifest> {
  const at = now();
  const night = requireNight(options.night ?? nightOf(at));
  const stuck = findStuckOrders(options.db, options.olderThanMs, at);
  const ctx: Examination = {
    db: options.db,
    clients: options.clients,
    keyTtlMs: options.keyTtlMs,
    timeoutMs: options.timeoutMs,
    at,
    model: options.model ?? coronerModel(),
    log: options.log ?? logLine,
  };
  const entries: ManifestEntry[] = [];
  for (const order of stuck) {
    entries.push(await examine(order, ctx));
  }
  const manifest = buildManifest(night, entries, at);
  ctx.log({ service: CORONER_NAME, event: "sweep_finished", night, stuck: entries.length, counts: manifest.counts });
  return manifest;
}
