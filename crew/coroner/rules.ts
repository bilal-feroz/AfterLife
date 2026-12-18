// The Coroner's rules: a pure function from a stuck order and its evidence to
// a class, the reasons for it and the steps the evidence proves done. The
// table in docs/ARCHITECTURE.md is evaluated top to bottom and the first rule
// that holds decides; whatever no rule allows acting on is QUARANTINE. No
// model is involved: a model only explains the decision afterwards.
//
// The two classes that act, RESUME and SAFE_EXECUTE, also need every
// consistent source to have answered and nothing to contradict them: an
// untagged charge that could be this order's, a refund, a charge only the
// search API shows, stock reserved twice, or a shipment or email with no
// charge behind it. Missing or contradictory evidence means QUARANTINE.

import type { Order } from "../../shop/db.ts";
import { SAGA_ACTOR } from "../../shop/jobs/durable/fulfil-order.ts";
import type {
  Charge,
  Evidence,
  EvidenceSystem,
  Message,
  OrderEvent,
  Reservation,
  Shipment,
  SystemEvidence,
} from "./evidence.ts";

export const CORONER_CLASSES = ["RESUME", "SAFE_EXECUTE", "WAIT_RECHECK", "RECONCILE", "QUARANTINE"] as const;

export type CoronerClass = (typeof CORONER_CLASSES)[number];

/** The steps of the order job the evidence can prove done. */
export const PROVEN_STEPS = ["reserve", "charge", "shipment", "email"] as const;

export type ProvenStep = (typeof PROVEN_STEPS)[number];

/** Each step the evidence proves done, with the ids that prove it. A step with no proof is absent. */
export type ConfirmedSteps = Partial<Record<ProvenStep, string[]>>;

export type Classification = {
  class: CoronerClass;
  reasons: string[];
  confirmedSteps: ConfirmedSteps;
};

/** Actors whose audit events mean idempotency keys were sent for the order. */
export const KEYED_ACTORS: readonly string[] = [SAGA_ACTOR];

/** The sources RESUME and SAFE_EXECUTE need answers from. The lagging search API is not one of them. */
export const REQUIRED_TO_ACT: readonly EvidenceSystem[] = [
  "payments",
  "untaggedCharges",
  "inventory",
  "shipping",
  "mail",
  "auditLog",
];

/** What the evidence says, reduced to what the rules read. Unreachable sources contribute nothing. */
type Facts = {
  order: Order;
  evidence: Evidence;
  /** Every charge the list API shows for the order. */
  charges: Charge[];
  /** Of those, the ones that took money and still hold it. */
  live: Charge[];
  refunded: Charge[];
  /** Charges the search API shows for the order that the list API does not. */
  searchOnly: Charge[];
  /** Untagged charges with the order's customer and amount. */
  candidates: Charge[];
  /** Live stock reservations. */
  reservations: Reservation[];
  /** Live shipments. */
  shipments: Shipment[];
  messages: Message[];
  /** Audit events showing idempotency keys sent for the order that may still be inside their window. */
  openKeys: OrderEvent[];
};

type Rule = {
  class: CoronerClass;
  /** The reasons the rule holds, or undefined when it does not. */
  holds(facts: Facts): string[] | undefined;
};

export function isCoronerClass(value: unknown): value is CoronerClass {
  return (CORONER_CLASSES as readonly unknown[]).includes(value);
}

/** `$49.99`. */
export function dollars(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? "" : "s"}`;
}

/** `24 hours`, `90 minutes` or `1500 ms`. */
export function formatDuration(ms: number): string {
  const hour = 3_600_000;
  const minute = 60_000;
  if (ms % hour === 0) {
    return plural(ms / hour, "hour");
  }
  return ms % minute === 0 ? plural(ms / minute, "minute") : `${ms} ms`;
}

function idList(records: readonly { id: string }[]): string {
  return records.map((record) => record.id).join(", ");
}

function seen<T>(system: SystemEvidence<T>): T[] {
  return system.reachable ? system.records : [];
}

function isOpenKey(event: OrderEvent, evidence: Evidence): boolean {
  const age = Date.parse(evidence.gatheredAt) - Date.parse(event.at);
  return KEYED_ACTORS.includes(event.actor) && age < evidence.keyTtlMs;
}

function chargesOnlySearchShows(evidence: Evidence): Charge[] {
  if (!evidence.payments.reachable) {
    return [];
  }
  const listed = new Set(evidence.payments.records.map((charge) => charge.id));
  return seen(evidence.paymentsSearch).filter((charge) => !listed.has(charge.id));
}

function factsOf(order: Order, evidence: Evidence): Facts {
  const charges = seen(evidence.payments);
  return {
    order,
    evidence,
    charges,
    live: charges.filter((charge) => charge.status === "succeeded"),
    refunded: charges.filter((charge) => charge.status === "refunded"),
    searchOnly: chargesOnlySearchShows(evidence),
    candidates: seen(evidence.untaggedCharges),
    reservations: seen(evidence.inventory).filter((held) => held.status === "reserved"),
    shipments: seen(evidence.shipping).filter((shipment) => shipment.status === "created"),
    messages: seen(evidence.mail),
    openKeys: seen(evidence.auditLog).filter((event) => isOpenKey(event, evidence)),
  };
}

// ---------------------------------------------------------------------------
// What stands in the way of acting

function unreachableReasons(evidence: Evidence, systems: readonly EvidenceSystem[]): string[] {
  return systems
    .filter((system) => !evidence[system].reachable)
    .map((system) => `${evidence[system].source} unreachable: ${evidence[system].error ?? "no answer"}`);
}

function candidateReasons(facts: Facts): string[] {
  return facts.candidates.map(
    (charge) =>
      `untagged charge ${charge.id} (${dollars(charge.amount_cents)} from ${charge.customer}, ${charge.status}, at ${charge.created_at}) has no order id but matches this order's customer and amount, so it may be this order's charge`,
  );
}

function refundedReasons(facts: Facts): string[] {
  return facts.refunded.map((charge) => `charge ${charge.id} for the order was refunded, so a compensation already ran on it`);
}

function searchOnlyReasons(facts: Facts): string[] {
  return facts.searchOnly.map(
    (charge) => `the lagging search API shows charge ${charge.id} that the consistent list API does not: the two contradict each other`,
  );
}

function openKeyReasons(facts: Facts): string[] {
  const latest = facts.openKeys.at(-1);
  return latest === undefined
    ? []
    : [
        `${latest.actor} sent idempotency keys for the order (audit event ${latest.event} at ${latest.at}), still inside their window of ${formatDuration(facts.evidence.keyTtlMs)}`,
      ];
}

function extraReservationReasons(facts: Facts): string[] {
  const count = facts.reservations.length;
  return count > 1 ? [`${count} live stock reservations (${idList(facts.reservations)}) for one order`] : [];
}

function chargeMismatchReasons(charge: Charge, order: Order): string[] {
  const reasons: string[] = [];
  if (charge.amount_cents !== order.amountCents) {
    reasons.push(
      `the one confirmed charge ${charge.id} is ${dollars(charge.amount_cents)} but the order is ${dollars(order.amountCents)}`,
    );
  }
  if (charge.customer !== order.customer) {
    reasons.push(`the one confirmed charge ${charge.id} is from ${charge.customer} but the order is ${order.customer}'s`);
  }
  return reasons;
}

function missingReservationReasons(facts: Facts): string[] {
  const answered = facts.evidence.inventory.reachable;
  return answered && facts.reservations.length === 0 ? ["the order is charged but holds no live stock reservation"] : [];
}

function extraShipmentReasons(facts: Facts): string[] {
  const count = facts.shipments.length;
  return count > 1 ? [`${count} live shipments (${idList(facts.shipments)}) for one order`] : [];
}

function unpaidEffectReasons(facts: Facts): string[] {
  const reasons: string[] = [];
  if (facts.shipments.length > 0) {
    reasons.push(`shipment ${idList(facts.shipments)} is booked but the order has no charge`);
  }
  if (facts.messages.length > 0) {
    reasons.push(`confirmation email ${idList(facts.messages)} was sent but the order has no charge`);
  }
  return reasons;
}

function resumeBlockers(facts: Facts, charge: Charge): string[] {
  return [
    ...unreachableReasons(facts.evidence, REQUIRED_TO_ACT),
    ...chargeMismatchReasons(charge, facts.order),
    ...refundedReasons(facts),
    ...candidateReasons(facts),
    ...searchOnlyReasons(facts),
    ...missingReservationReasons(facts),
    ...extraReservationReasons(facts),
    ...extraShipmentReasons(facts),
  ];
}

function safeExecuteBlockers(facts: Facts): string[] {
  return [
    ...unreachableReasons(facts.evidence, REQUIRED_TO_ACT),
    ...refundedReasons(facts),
    ...candidateReasons(facts),
    ...openKeyReasons(facts),
    ...searchOnlyReasons(facts),
    ...extraReservationReasons(facts),
    ...unpaidEffectReasons(facts),
  ];
}

// ---------------------------------------------------------------------------
// The table, top to bottom

function noCandidateReason(order: Order): string {
  return `no untagged charge from ${order.customer} for ${dollars(order.amountCents)} since the order was placed`;
}

function progressReasons(facts: Facts): string[] {
  return [
    facts.shipments.length === 0 ? "no shipment booked yet" : `shipment ${idList(facts.shipments)} is already booked`,
    facts.messages.length === 0
      ? "no confirmation email sent yet"
      : `confirmation email ${idList(facts.messages)} was already sent`,
  ];
}

function resume(facts: Facts): string[] | undefined {
  const [charge] = facts.live;
  if (!facts.evidence.payments.reachable || facts.live.length !== 1 || charge === undefined) {
    return undefined;
  }
  if (resumeBlockers(facts, charge).length > 0) {
    return undefined;
  }
  return [
    `the consistent list API confirms exactly one charge for the order: ${charge.id}, ${dollars(charge.amount_cents)} from ${charge.customer}, matching the order`,
    `stock reservation ${idList(facts.reservations)} is live`,
    noCandidateReason(facts.order),
    ...progressReasons(facts),
  ];
}

function safeExecute(facts: Facts): string[] | undefined {
  if (!facts.evidence.payments.reachable || facts.charges.length > 0) {
    return undefined;
  }
  if (safeExecuteBlockers(facts).length > 0) {
    return undefined;
  }
  return [
    "the consistent list API shows no charge for the order",
    noCandidateReason(facts.order),
    `no idempotency key for the order was sent in the last ${formatDuration(facts.evidence.keyTtlMs)}`,
    facts.reservations.length === 0
      ? "no stock reserved yet"
      : `stock reservation ${idList(facts.reservations)} is live`,
    "no shipment booked and no email sent",
  ];
}

function waitRecheck(facts: Facts): string[] | undefined {
  const { payments, paymentsSearch } = facts.evidence;
  if (payments.reachable || !paymentsSearch.reachable || paymentsSearch.records.length > 0) {
    return undefined;
  }
  return [
    `${payments.source} unreachable: ${payments.error ?? "no answer"}`,
    "only the lagging search API answered, and it found no charge for the order",
    "not found is not never happened: recheck on the next sweep",
  ];
}

function reconcile(facts: Facts): string[] | undefined {
  const [kept, ...extras] = facts.live;
  if (!facts.evidence.payments.reachable || kept === undefined || extras.length === 0) {
    return undefined;
  }
  const listed = facts.live.map((charge) => `${charge.id} (${dollars(charge.amount_cents)})`).join(", ");
  return [
    `the consistent list API confirms ${facts.live.length} charges for one order: ${listed}`,
    `keep ${kept.id}, the first; propose refunding ${idList(extras)} for a human to approve`,
    ...candidateReasons(facts),
  ];
}

const RULES: readonly Rule[] = [
  { class: "RESUME", holds: resume },
  { class: "SAFE_EXECUTE", holds: safeExecute },
  { class: "WAIT_RECHECK", holds: waitRecheck },
  { class: "RECONCILE", holds: reconcile },
];

function quarantineReasons(facts: Facts): string[] {
  const { payments, paymentsSearch } = facts.evidence;
  if (!payments.reachable) {
    return [
      `${payments.source} unreachable: ${payments.error ?? "no answer"}`,
      paymentsSearch.reachable
        ? `the lagging search API shows charge ${idList(paymentsSearch.records)} that the list API cannot confirm`
        : `${paymentsSearch.source} unreachable too: ${paymentsSearch.error ?? "no answer"}`,
    ];
  }
  const [charge] = facts.live;
  return facts.live.length === 1 && charge !== undefined ? resumeBlockers(facts, charge) : safeExecuteBlockers(facts);
}

function confirmedStepsOf(facts: Facts): ConfirmedSteps {
  const proofs: Readonly<Record<ProvenStep, readonly { id: string }[]>> = {
    reserve: facts.reservations,
    charge: facts.live,
    shipment: facts.shipments,
    email: facts.messages,
  };
  const steps: ConfirmedSteps = {};
  for (const step of PROVEN_STEPS) {
    if (proofs[step].length > 0) {
      steps[step] = proofs[step].map((record) => record.id);
    }
  }
  return steps;
}

/**
 * Classify a stuck order from its evidence: the first rule of the table that
 * holds, else QUARANTINE, with the reasons and the steps the evidence proves
 * done. Pure: reads nothing but its arguments and changes neither. Throws
 * only when the evidence is about another order.
 */
export function classify(order: Order, evidence: Evidence): Classification {
  if (evidence.orderId !== order.id) {
    throw new Error(`evidence for ${evidence.orderId} cannot classify ${order.id}`);
  }
  const facts = factsOf(order, evidence);
  const confirmedSteps = confirmedStepsOf(facts);
  for (const rule of RULES) {
    const reasons = rule.holds(facts);
    if (reasons !== undefined) {
      return { class: rule.class, reasons, confirmedSteps };
    }
  }
  const reasons = quarantineReasons(facts);
  return {
    class: "QUARANTINE",
    reasons: reasons.length > 0 ? reasons : ["the evidence matches no rule that allows acting"],
    confirmedSteps,
  };
}
