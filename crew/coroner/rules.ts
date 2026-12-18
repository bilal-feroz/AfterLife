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
//
// Aftercare is the second, smaller table: an order the Resurrector finished
// is looked at again, because its fence guards only the shop's own row and a
// legacy worker that wakes up late can still call the services. Exactly one
// of each effect is fine; a second charge means RECONCILE, and any other
// duplicate or missing effect means QUARANTINE.

import type { Order } from "../../shop/db.ts";
import { KEYED_ACTORS } from "../actors.ts";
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

export { KEYED_ACTORS };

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

// ---------------------------------------------------------------------------
// Aftercare: an order the Resurrector finished, looked at again

/** What looking again at an order the Resurrector finished found. */
export type AftercareFinding =
  /** Exactly one live charge, reservation and shipment, and one email. */
  | { status: "ok" }
  /** Nothing wrong was seen, but a source that could show it did not answer: look again next sweep. */
  | { status: "unconfirmed"; reasons: string[] }
  /** A duplicate or missing effect: the order goes in the manifest. */
  | { status: "found"; classification: Classification };

/** The sources aftercare needs answers from to call an order fine. */
export const REQUIRED_FOR_AFTERCARE: readonly EvidenceSystem[] = [
  "payments",
  "untaggedCharges",
  "inventory",
  "shipping",
  "mail",
];

/** One record of an effect, with when it happened and how a reason names it. */
type Dated = { at: string; what: string };

/** One effect of the order job: its live records, and whether its source answered. */
type Effect = { noun: string; reachable: boolean; records: Dated[] };

function byTime<T extends { at: string }>(records: readonly T[]): T[] {
  return [...records].sort((first, second) => Date.parse(first.at) - Date.parse(second.at));
}

/** `at <at>, after (or before) the Resurrector finished at <finishedAt>`. */
function againstFinish(at: string, finishedAt: string): string {
  const side = Date.parse(at) > Date.parse(finishedAt) ? "after" : "before";
  return `at ${at}, ${side} the Resurrector finished at ${finishedAt}`;
}

/** A duplicate record, named with its time against the Resurrector's finish. */
function duplicateReason(record: Dated, finishedAt: string): string {
  const late = Date.parse(record.at) > Date.parse(finishedAt);
  return `${late ? "a late worker acted after recovery: " : ""}${record.what} ${againstFinish(record.at, finishedAt)}`;
}

function chargeDated(charge: Charge): Dated {
  return { at: charge.created_at, what: `charge ${charge.id} (${dollars(charge.amount_cents)}) made` };
}

function effectsOf(facts: Facts): Effect[] {
  const { evidence } = facts;
  return [
    {
      noun: "live stock reservation",
      reachable: evidence.inventory.reachable,
      records: facts.reservations.map((held) => ({ at: held.created_at, what: `stock reservation ${held.id} taken` })),
    },
    {
      noun: "live shipment",
      reachable: evidence.shipping.reachable,
      records: facts.shipments.map((shipment) => ({ at: shipment.created_at, what: `shipment ${shipment.id} booked` })),
    },
    {
      noun: "confirmation email",
      reachable: evidence.mail.reachable,
      records: facts.messages.map((sent) => ({ at: sent.sent_at, what: `email ${sent.id} sent` })),
    },
  ];
}

function missingReason(noun: string): string {
  return `the order ended DONE after recovery but the evidence shows no ${noun}`;
}

/** Every record after the first, in time order; or why there is none at all. */
function effectReasons(effect: Effect, finishedAt: string): string[] {
  if (!effect.reachable) {
    return [];
  }
  if (effect.records.length === 0) {
    return [missingReason(effect.noun)];
  }
  return byTime(effect.records)
    .slice(1)
    .map((record) => duplicateReason(record, finishedAt));
}

/** Two or more live charges: name each extra against the finish, and propose refunding it. */
function chargedAgainReasons(facts: Facts, finishedAt: string): string[] {
  const live = [...facts.live].sort((first, second) => Date.parse(first.created_at) - Date.parse(second.created_at));
  const [kept, ...extras] = live;
  if (kept === undefined || extras.length === 0) {
    return [];
  }
  const listed = live.map((charge) => `${charge.id} (${dollars(charge.amount_cents)})`).join(", ");
  return [
    ...extras.map((charge) => duplicateReason(chargeDated(charge), finishedAt)),
    `the consistent list API confirms ${live.length} live charges for one order the Resurrector finished: ${listed}`,
    `keep ${kept.id}, the first; propose refunding ${idList(extras)} for a human to approve`,
  ];
}

function noChargeReasons(facts: Facts): string[] {
  return facts.evidence.payments.reachable && facts.live.length === 0 ? [missingReason("live charge")] : [];
}

/** Live untagged charges with the order's customer and amount: each may be a second charge. */
function untaggedAgainReasons(facts: Facts, finishedAt: string): string[] {
  return facts.candidates
    .filter((charge) => charge.status === "succeeded")
    .map(
      (charge) =>
        `untagged charge ${charge.id} (${dollars(charge.amount_cents)} from ${charge.customer}) has no order id but matches this order's customer and amount, so it may be a second charge; it was made ${againstFinish(charge.created_at, finishedAt)}`,
    );
}

function found(decided: CoronerClass, reasons: string[], confirmedSteps: ConfirmedSteps): AftercareFinding {
  return { status: "found", classification: { class: decided, reasons, confirmedSteps } };
}

/**
 * Look again at an order the Resurrector finished at `finishedAt`, from fresh
 * evidence. More than one live charge is RECONCILE; any other duplicate effect
 * (stock, shipment, email, an untagged charge) or a missing one is QUARANTINE;
 * exactly one of each is ok. When nothing is wrong but a source did not
 * answer, the order is unconfirmed and is looked at again next sweep. Pure,
 * like classify; throws only when the evidence is about another order.
 */
export function aftercare(order: Order, evidence: Evidence, finishedAt: string): AftercareFinding {
  if (evidence.orderId !== order.id) {
    throw new Error(`evidence for ${evidence.orderId} cannot look again at ${order.id}`);
  }
  const facts = factsOf(order, evidence);
  const chargedAgain = chargedAgainReasons(facts, finishedAt);
  const other = [
    ...effectsOf(facts).flatMap((effect) => effectReasons(effect, finishedAt)),
    ...untaggedAgainReasons(facts, finishedAt),
    ...noChargeReasons(facts),
  ];
  const unreachable = unreachableReasons(evidence, REQUIRED_FOR_AFTERCARE);
  const confirmedSteps = confirmedStepsOf(facts);
  if (chargedAgain.length > 0) {
    return found("RECONCILE", [...chargedAgain, ...other, ...unreachable], confirmedSteps);
  }
  if (other.length > 0) {
    return found("QUARANTINE", [...other, ...unreachable], confirmedSteps);
  }
  return unreachable.length > 0 ? { status: "unconfirmed", reasons: unreachable } : { status: "ok" };
}
