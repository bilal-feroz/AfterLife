// The Coroner's sweep: find every order stuck in PROCESSING, read the evidence
// about each, classify it by the rules, have it explained, and return the
// Recovery Manifest. Then aftercare: look again at every order the
// Resurrector finished within the key window, because its fence guards only
// the shop's own row and a legacy worker that wakes up late can still call the
// services. Aftercare adds an entry only when it finds something.
//
// The sweep only reads: it changes no order, no audit log and no service.
// Writing the manifest is writeManifest's job.

import type { DatabaseSync } from "node:sqlite";
import type { ModelProvider } from "@future-agi/omega-core";
import { MAX_HOLD_MS } from "../../chaos/crashpoints.ts";
import { logLine, type Logger } from "../../services/kit/http.ts";
import { keyTtlOption, readInteger, requireNonNegativeInteger, type Env } from "../../services/kit/service.ts";
import type { ServiceClients } from "../../shop/clients.ts";
import { now } from "../../shop/clock.ts";
import { getOrder, listEventsSince, listOrdersByStatus, type Order } from "../../shop/db.ts";
import { isStuck } from "../../shop/jobs/legacy/retry-stuck.ts";
import { RESURRECTED_EVENT, RESURRECTOR_ACTOR } from "../actors.ts";
import { describeError, gatherEvidence, PAYMENTS_ENV_PREFIX, type Evidence } from "./evidence.ts";
import { coronerModel, explain, fallbackExplanation } from "./explain.ts";
import {
  buildManifest,
  requireNight,
  summarizeEvidence,
  type Aftercare,
  type Manifest,
  type ManifestDecision,
  type ManifestEntry,
} from "./manifest.ts";
import { aftercare, classify, type Classification } from "./rules.ts";

/** Names the Coroner in log lines. */
export const CORONER_NAME = "coroner";

// ---------------------------------------------------------------------------
// When an order counts as stuck
//
// The Resurrector's fence guards the shop's own row, not the services, so the
// other defence is time: an order counts as stuck only once no live legacy
// worker can still act on it.
//
// The legacy job's last shop write is PROCESSING, as it starts. After that it
// makes four service calls (reserve, charge, shipment, email), one after the
// other, before it writes to the shop again. The shop's clients and the
// payments client set no timeout, and the legacy job passes no AbortSignal,
// so each call is bounded only by Node's fetch (undici) defaults: up to 10 s
// to connect, then up to 300 s for the reply's headers. The services write
// each JSON reply in one piece, so the body follows the headers at once. A
// call that times out throws, and the job's next act is its FAILED write, a
// shop write. So a live legacy worker can act for at most 4 x 310 s = 20 min
// 40 s after its last shop write.
//
// A job paused at a crash point (chaos runs only) ends itself after
// MAX_HOLD_MS, 5 minutes, without another call. Counted as a delay anyway, it
// gives 25 min 40 s. The default of 30 minutes is above that.
//
// A process the OS has frozen (suspended, stopped in a debugger) has no bound
// at all. That is what aftercare is for.

/** How long Node's fetch waits to connect (undici's default `connect.timeout`). */
export const FETCH_CONNECT_TIMEOUT_MS = 10_000;

/** How long Node's fetch waits for a reply's headers (undici's default `headersTimeout`). */
export const FETCH_HEADERS_TIMEOUT_MS = 300_000;

/** The service calls the legacy job makes between its PROCESSING write and its next shop write. */
export const LEGACY_CALLS_AFTER_LAST_WRITE = 4;

/** The longest a live legacy worker can still act after its last shop write, counting a crash-point pause too. */
export const LEGACY_REACH_MS =
  LEGACY_CALLS_AFTER_LAST_WRITE * (FETCH_CONNECT_TIMEOUT_MS + FETCH_HEADERS_TIMEOUT_MS) + MAX_HOLD_MS;

/** An order counts as stuck once it has been PROCESSING, unchanged, this long: above LEGACY_REACH_MS. */
export const DEFAULT_STUCK_AFTER_MS = 30 * 60_000;

/** The variable that overrides DEFAULT_STUCK_AFTER_MS. */
export const STUCK_AFTER_ENV = "CORONER_STUCK_AFTER_MS";

/** The stuck threshold: `CORONER_STUCK_AFTER_MS`, else DEFAULT_STUCK_AFTER_MS. */
export function stuckAfterMs(env: Env = process.env): number {
  return readInteger(env, STUCK_AFTER_ENV, DEFAULT_STUCK_AFTER_MS);
}

export type SweepOptions = {
  db: DatabaseSync;
  clients: ServiceClients;
  /**
   * An order is stuck once it has been PROCESSING, unchanged, for longer than
   * this. Defaults to stuckAfterMs(): `CORONER_STUCK_AFTER_MS`, else 30 minutes.
   */
  olderThanMs?: number;
  /** The night the manifest is for, `YYYY-MM-DD`. Defaults to today (UTC) on the shop's clock. */
  night?: string;
  /** Explains each decision. Defaults to coronerModel(). */
  model?: ModelProvider;
  /** Defaults to `PAYMENTS_KEY_TTL_MS`, else 24 hours. Aftercare looks back this far. */
  keyTtlMs?: number;
  /** How long one evidence read may take. */
  timeoutMs?: number;
  /** Gets one log line per order and one for the sweep. Defaults to one JSON line on stdout. */
  log?: Logger;
};

type Examination = {
  db: DatabaseSync;
  clients: ServiceClients;
  keyTtlMs: number;
  timeoutMs?: number;
  at: string;
  model: ModelProvider;
  log: Logger;
};

/** An order the Resurrector finished, and when: its latest `resurrected` event. */
export type Resurrected = { order: Order; resurrectedAt: string };

/** The night an ISO time falls in: its UTC date. */
export function nightOf(at: string): string {
  return at.slice(0, 10);
}

/** PROCESSING orders last written more than `olderThanMs` before `at`, oldest first. */
export function findStuckOrders(db: DatabaseSync, olderThanMs: number, at: string): Order[] {
  requireNonNegativeInteger("olderThanMs", olderThanMs);
  return listOrdersByStatus(db, "PROCESSING").filter((order) => isStuck(order, olderThanMs, at));
}

/**
 * DONE orders the Resurrector finished at or after `since` (an ISO time), in
 * the order it finished them, each with the time of its latest `resurrected`
 * event.
 */
export function findResurrectedOrders(db: DatabaseSync, since: string): Resurrected[] {
  const latest = new Map<string, string>();
  for (const event of listEventsSince(db, RESURRECTOR_ACTOR, RESURRECTED_EVENT, since)) {
    latest.set(event.orderId, event.at);
  }
  const resurrected: Resurrected[] = [];
  for (const [orderId, resurrectedAt] of latest) {
    const order = getOrder(db, orderId);
    if (order?.status === "DONE") {
      resurrected.push({ order, resurrectedAt });
    }
  }
  return resurrected;
}

/** The start of the key window that ends at `at`. */
export function windowStart(at: string, keyTtlMs: number): string {
  return new Date(Date.parse(at) - keyTtlMs).toISOString();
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

function evidenceFor(order: Order, ctx: Examination): Promise<Evidence> {
  return gatherEvidence(order, ctx.clients, {
    db: ctx.db,
    at: ctx.at,
    keyTtlMs: ctx.keyTtlMs,
    timeoutMs: ctx.timeoutMs,
  });
}

/** The manifest entry for a decision about `order`: the decision, its evidence and its explanation. */
async function entryFor(
  order: Order,
  evidence: Evidence,
  decided: Classification,
  ctx: Examination,
  care?: Aftercare,
): Promise<ManifestEntry> {
  const decision: ManifestDecision = {
    orderId: order.id,
    class: decided.class,
    reasons: decided.reasons,
    confirmedSteps: decided.confirmedSteps,
    evidence: summarizeEvidence(evidence),
    ...(care === undefined ? {} : { aftercare: care }),
  };
  const explanation = await explanationFor(decision, ctx);
  ctx.log({
    service: CORONER_NAME,
    event: "order_classified",
    order_id: order.id,
    class: decision.class,
    ...(care === undefined ? {} : { aftercare: true }),
  });
  return { ...decision, explanation };
}

async function examine(order: Order, ctx: Examination): Promise<ManifestEntry> {
  const evidence = await evidenceFor(order, ctx);
  return await entryFor(order, evidence, classify(order, evidence), ctx);
}

/**
 * Look again at an order the Resurrector finished. Returns its manifest entry
 * when aftercare finds a duplicate or missing effect; otherwise logs
 * `aftercare_ok`, or `aftercare_unconfirmed` when a source did not answer, and
 * returns undefined.
 */
async function lookAgain({ order, resurrectedAt }: Resurrected, ctx: Examination): Promise<ManifestEntry | undefined> {
  const evidence = await evidenceFor(order, ctx);
  const finding = aftercare(order, evidence, resurrectedAt);
  if (finding.status === "found") {
    return await entryFor(order, evidence, finding.classification, ctx, { resurrectedAt });
  }
  const line = { service: CORONER_NAME, order_id: order.id, resurrected_at: resurrectedAt };
  ctx.log(
    finding.status === "ok"
      ? { ...line, event: "aftercare_ok" }
      : { ...line, event: "aftercare_unconfirmed", reasons: finding.reasons },
  );
  return undefined;
}

/**
 * Find the stuck orders and return their Recovery Manifest, one entry per
 * order, oldest first, then one entry per order the Resurrector finished
 * within the key window in which aftercare found something. Orders are
 * examined one at a time. Changes nothing.
 */
export async function sweep(options: SweepOptions): Promise<Manifest> {
  const at = now();
  const night = requireNight(options.night ?? nightOf(at));
  const stuck = findStuckOrders(options.db, options.olderThanMs ?? stuckAfterMs(), at);
  const ctx: Examination = {
    db: options.db,
    clients: options.clients,
    keyTtlMs: keyTtlOption(PAYMENTS_ENV_PREFIX, options.keyTtlMs),
    timeoutMs: options.timeoutMs,
    at,
    model: options.model ?? coronerModel(),
    log: options.log ?? logLine,
  };
  const resurrected = findResurrectedOrders(options.db, windowStart(at, ctx.keyTtlMs));
  const entries: ManifestEntry[] = [];
  for (const order of stuck) {
    entries.push(await examine(order, ctx));
  }
  for (const finished of resurrected) {
    const entry = await lookAgain(finished, ctx);
    if (entry !== undefined) {
      entries.push(entry);
    }
  }
  const manifest = buildManifest(night, entries, at);
  ctx.log({
    service: CORONER_NAME,
    event: "sweep_finished",
    night,
    stuck: stuck.length,
    aftercare: resurrected.length,
    counts: manifest.counts,
  });
  return manifest;
}
