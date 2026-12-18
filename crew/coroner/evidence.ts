// The Coroner's evidence: what each system independently says happened to one
// order. Every read only looks: nothing here changes state. A source that
// cannot be read is evidence too, so it is recorded as unreachable, with why,
// and never thrown.
//
// Payments is read three ways: the consistent list API by order id, the
// lagging search API by order id, and a fallback scan of the customer's
// charges (list API) for untagged ones, with no `metadata.order_id`, that have
// the order's amount and were made no earlier than the order. Older legacy
// code sent such charges, and only customer and amount can tie them to an
// order, so each one is a candidate, never a proof.

import type { DatabaseSync } from "node:sqlite";
import { errorMessage } from "../../services/kit/http.ts";
import { keyTtlOption, requireNonNegativeInteger } from "../../services/kit/service.ts";
import type { Charge } from "../../services/payments/client.ts";
import type { Message, Reservation, ServiceClients, Shipment } from "../../shop/clients.ts";
import { now } from "../../shop/clock.ts";
import { listEvents, type Order, type OrderEvent } from "../../shop/db.ts";

export type { Charge, Message, OrderEvent, Reservation, Shipment };

/** The payment service's environment prefix: its key TTL is `PAYMENTS_KEY_TTL_MS`. */
export const PAYMENTS_ENV_PREFIX = "PAYMENTS";

/** How long one read may take before its source counts as unreachable. */
export const DEFAULT_EVIDENCE_TIMEOUT_MS = 10_000;

/** Every source the Coroner reads, in the order the manifest lists them. */
export const EVIDENCE_SYSTEMS = [
  "payments",
  "paymentsSearch",
  "untaggedCharges",
  "inventory",
  "shipping",
  "mail",
  "auditLog",
] as const;

export type EvidenceSystem = (typeof EVIDENCE_SYSTEMS)[number];

/** What a source is called in the manifest, and whether it shows every write at once. */
export type SourceInfo = { source: string; consistent: boolean };

export const SOURCES: Readonly<Record<EvidenceSystem, SourceInfo>> = {
  payments: { source: "payments list API (GET /charges?order_id=)", consistent: true },
  paymentsSearch: { source: "payments search API (GET /charges/search?order_id=)", consistent: false },
  untaggedCharges: {
    source: "payments list API, untagged charges (GET /charges?customer=)",
    consistent: true,
  },
  inventory: { source: "inventory reservations (GET /reservations?order_id=)", consistent: true },
  shipping: { source: "shipping shipments (GET /shipments?order_id=)", consistent: true },
  mail: { source: "mail outbox (GET /messages?order_id=)", consistent: true },
  auditLog: { source: "shop audit log (order_events)", consistent: true },
};

/** What one source said. An unreachable source has no records and says why in `error`. */
export type SystemEvidence<T> = {
  source: string;
  reachable: boolean;
  records: T[];
  /** False for a source that lags behind writes, such as the search API. */
  consistent: boolean;
  error?: string;
};

/** Everything the Coroner read about one order. */
export type Evidence = {
  orderId: string;
  /** When the reads started, as an ISO time on the shop's clock. */
  gatheredAt: string;
  /** How long the payment service keeps an idempotency key. */
  keyTtlMs: number;
  payments: SystemEvidence<Charge>;
  paymentsSearch: SystemEvidence<Charge>;
  untaggedCharges: SystemEvidence<Charge>;
  inventory: SystemEvidence<Reservation>;
  shipping: SystemEvidence<Shipment>;
  mail: SystemEvidence<Message>;
  auditLog: SystemEvidence<OrderEvent>;
};

export type EvidenceOptions = {
  /** The shop database, for the order's audit log. */
  db: DatabaseSync;
  /** "Now" as an ISO time. Defaults to the shop's clock. */
  at?: string;
  /** Defaults to `PAYMENTS_KEY_TTL_MS`, else 24 hours, as the payment service does. */
  keyTtlMs?: number;
  /** Defaults to DEFAULT_EVIDENCE_TIMEOUT_MS. */
  timeoutMs?: number;
};

type Read<T> = () => Promise<T[]> | T[];

/** A source that answered with `records`. */
export function reachableEvidence<T>(system: EvidenceSystem, records: T[]): SystemEvidence<T> {
  const { source, consistent } = SOURCES[system];
  return { source, reachable: true, records, consistent };
}

/** A source that could not be read, and why. */
export function unreachableEvidence<T = never>(system: EvidenceSystem, error: string): SystemEvidence<T> {
  const { source, consistent } = SOURCES[system];
  return { source, reachable: false, records: [], consistent, error };
}

/** An error's message, plus its cause's code or message: fetch keeps ECONNREFUSED there. */
export function describeError(error: unknown): string {
  const message = errorMessage(error);
  const cause: unknown = error instanceof Error ? error.cause : undefined;
  if (cause === undefined) {
    return message;
  }
  const code: unknown = typeof cause === "object" && cause !== null ? Reflect.get(cause, "code") : undefined;
  return `${message} (${typeof code === "string" ? code : errorMessage(cause)})`;
}

/** `work`, or a rejection once `timeoutMs` passes without an answer. */
export async function withTimeout<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`no answer within ${timeoutMs} ms`)), timeoutMs);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

async function probe<T>(system: EvidenceSystem, read: Read<T>, timeoutMs: number): Promise<SystemEvidence<T>> {
  try {
    return reachableEvidence(system, await withTimeout(Promise.resolve().then(read), timeoutMs));
  } catch (error) {
    return unreachableEvidence(system, describeError(error));
  }
}

/**
 * Whether `charge` could be an untagged legacy charge for `order`: no order
 * id, the order's customer and amount, and made no earlier than the order was
 * placed (a charge for an order cannot be older than the order).
 */
export function isUntaggedCandidate(charge: Charge, order: Order): boolean {
  return (
    charge.metadata.order_id === undefined &&
    charge.customer === order.customer &&
    charge.amount_cents === order.amountCents &&
    Date.parse(charge.created_at) >= Date.parse(order.createdAt)
  );
}

async function untaggedCandidates(clients: ServiceClients, order: Order): Promise<Charge[]> {
  const charges = await clients.payments.listCharges({ customer: order.customer });
  return charges.filter((charge) => isUntaggedCandidate(charge, order));
}

/**
 * Read every source about `order`, all at once. Never throws for a source
 * that fails or hangs: it is recorded as unreachable. Changes nothing.
 */
export async function gatherEvidence(
  order: Order,
  clients: ServiceClients,
  options: EvidenceOptions,
): Promise<Evidence> {
  const gatheredAt = options.at ?? now();
  const keyTtlMs = keyTtlOption(PAYMENTS_ENV_PREFIX, options.keyTtlMs);
  const timeoutMs = requireNonNegativeInteger("timeoutMs", options.timeoutMs ?? DEFAULT_EVIDENCE_TIMEOUT_MS);
  const look = <T>(system: EvidenceSystem, read: Read<T>): Promise<SystemEvidence<T>> =>
    probe(system, read, timeoutMs);
  const byOrder = { order_id: order.id };
  const [payments, paymentsSearch, untaggedCharges, inventory, shipping, mail, auditLog] = await Promise.all([
    look("payments", () => clients.payments.listCharges(byOrder)),
    look("paymentsSearch", () => clients.payments.searchCharges(byOrder)),
    look("untaggedCharges", () => untaggedCandidates(clients, order)),
    look("inventory", () => clients.inventory.listReservations(order.id)),
    look("shipping", () => clients.shipping.listShipments(order.id)),
    look("mail", () => clients.mail.listMessages(order.id)),
    look("auditLog", () => listEvents(options.db, order.id)),
  ]);
  return {
    orderId: order.id,
    gatheredAt,
    keyTtlMs,
    payments,
    paymentsSearch,
    untaggedCharges,
    inventory,
    shipping,
    mail,
    auditLog,
  };
}
