import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Order } from "../../shop/db.ts";
import { SAGA_ACTOR } from "../../shop/jobs/durable/fulfil-order.ts";
import { KEYED_ACTORS, RESURRECTOR_ACTOR } from "../actors.ts";
import { LEGACY_ACTOR } from "../../shop/jobs/legacy/fulfil-order.ts";
import {
  reachableEvidence,
  unreachableEvidence,
  type Charge,
  type Evidence,
  type Message,
  type OrderEvent,
  type Reservation,
  type Shipment,
} from "./evidence.ts";
import {
  aftercare,
  CORONER_CLASSES,
  classify,
  dollars,
  formatDuration,
  isCoronerClass,
  type ConfirmedSteps,
  type CoronerClass,
} from "./rules.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GATHERED_AT = "2026-01-02T00:00:00.000Z";

const ORDER: Order = {
  id: "ord_1",
  customer: "cus_ada",
  sku: "SKU-LAMP",
  quantity: 1,
  amountCents: 4999,
  address: "12 St James's Square, London",
  status: "PROCESSING",
  fence: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

function charge(id: string, changes: Partial<Charge> = {}): Charge {
  return {
    id,
    amount_cents: 4999,
    customer: "cus_ada",
    metadata: { order_id: "ord_1" },
    status: "succeeded",
    created_at: "2026-01-01T00:01:00.000Z",
    ...changes,
  };
}

function untagged(id: string): Charge {
  return charge(id, { metadata: {} });
}

function reservation(id: string, status: Reservation["status"] = "reserved"): Reservation {
  return {
    id,
    order_id: "ord_1",
    sku: "SKU-LAMP",
    quantity: 1,
    status,
    created_at: "2026-01-01T00:00:30.000Z",
    released_at: null,
  };
}

function shipment(id: string, status: Shipment["status"] = "created"): Shipment {
  return {
    id,
    order_id: "ord_1",
    address: ORDER.address,
    status,
    created_at: "2026-01-01T00:02:00.000Z",
    cancelled_at: null,
  };
}

function message(id: string): Message {
  return {
    id,
    to: "cus_ada@example.com",
    order_id: "ord_1",
    subject: "Your order ord_1 is on its way",
    body: "...",
    sent_at: "2026-01-01T00:03:00.000Z",
  };
}

function auditEvent(id: number, actor: string, at: string): OrderEvent {
  return { id, orderId: "ord_1", at, actor, event: "started", detail: null };
}

/** Evidence where every source answered: stock reserved, nothing charged, shipped or emailed. */
function evidence(changes: Partial<Evidence> = {}): Evidence {
  return {
    orderId: "ord_1",
    gatheredAt: GATHERED_AT,
    keyTtlMs: DAY,
    payments: reachableEvidence("payments", []),
    paymentsSearch: reachableEvidence("paymentsSearch", []),
    untaggedCharges: reachableEvidence("untaggedCharges", []),
    inventory: reachableEvidence("inventory", [reservation("res_1")]),
    shipping: reachableEvidence("shipping", []),
    mail: reachableEvidence("mail", []),
    auditLog: reachableEvidence("auditLog", []),
    ...changes,
  };
}

const PAYMENTS_DOWN = unreachableEvidence("payments", "payments service replied 503 service_unavailable");
const SEARCH_DOWN = unreachableEvidence("paymentsSearch", "payments service replied 503 service_unavailable");
const SCAN_DOWN = unreachableEvidence("untaggedCharges", "payments service replied 503 service_unavailable");

function charged(...charges: Charge[]): Partial<Evidence> {
  return { payments: reachableEvidence("payments", charges) };
}

type Case = {
  name: string;
  evidence: Evidence;
  class: CoronerClass;
  /** Every pattern must match one of the reasons. */
  reasons: RegExp[];
  confirmedSteps: ConfirmedSteps;
};

const CASES: readonly Case[] = [
  {
    name: "charge confirmed once",
    evidence: evidence(charged(charge("ch_1"))),
    class: "RESUME",
    reasons: [/confirms exactly one charge for the order: ch_1, \$49\.99 from cus_ada/, /res_1 is live/, /no shipment/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
  },
  {
    name: "charge confirmed once, already shipped and emailed",
    evidence: evidence({
      ...charged(charge("ch_1")),
      shipping: reachableEvidence("shipping", [shipment("shp_1"), shipment("shp_old", "cancelled")]),
      mail: reachableEvidence("mail", [message("msg_1")]),
    }),
    class: "RESUME",
    reasons: [/shipment shp_1 is already booked/, /email msg_1 was already sent/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"], shipment: ["shp_1"], email: ["msg_1"] },
  },
  {
    name: "charge confirmed once while the lagging search API is down",
    evidence: evidence({ ...charged(charge("ch_1")), paymentsSearch: SEARCH_DOWN }),
    class: "RESUME",
    reasons: [/exactly one charge/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
  },
  {
    name: "list API reachable and empty",
    evidence: evidence(),
    class: "SAFE_EXECUTE",
    reasons: [/shows no charge for the order/, /no untagged charge from cus_ada for \$49\.99/, /last 24 hours/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "list API reachable and empty, nothing reserved yet",
    evidence: evidence({ inventory: reachableEvidence("inventory", [reservation("res_0", "released")]) }),
    class: "SAFE_EXECUTE",
    reasons: [/no stock reserved yet/],
    confirmedSteps: {},
  },
  {
    name: "list API empty, the saga's keys expired, the legacy worker sent none",
    evidence: evidence({
      auditLog: reachableEvidence("auditLog", [
        auditEvent(1, SAGA_ACTOR, "2026-01-01T00:00:00.000Z"),
        auditEvent(2, LEGACY_ACTOR, "2026-01-01T23:00:00.000Z"),
      ]),
    }),
    class: "SAFE_EXECUTE",
    reasons: [/no idempotency key/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "payments down, search lagging",
    evidence: evidence({ payments: PAYMENTS_DOWN, untaggedCharges: SCAN_DOWN }),
    class: "WAIT_RECHECK",
    reasons: [/list API .* unreachable: payments service replied 503/, /only the lagging search API answered/, /recheck/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "two charges",
    evidence: evidence(charged(charge("ch_1"), charge("ch_2"))),
    class: "RECONCILE",
    reasons: [/confirms 2 charges for one order: ch_1 \(\$49\.99\), ch_2 \(\$49\.99\)/, /keep ch_1, the first; propose refunding ch_2/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1", "ch_2"] },
  },
  {
    name: "three charges, one refunded already, with an untagged one too",
    evidence: evidence({
      ...charged(charge("ch_1"), charge("ch_2", { status: "refunded" }), charge("ch_3"), charge("ch_4")),
      untaggedCharges: reachableEvidence("untaggedCharges", [untagged("ch_legacy")]),
    }),
    class: "RECONCILE",
    reasons: [/confirms 3 charges/, /propose refunding ch_3, ch_4/, /untagged charge ch_legacy/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1", "ch_3", "ch_4"] },
  },
  {
    name: "untagged charge with matching amount and customer",
    evidence: evidence({ untaggedCharges: reachableEvidence("untaggedCharges", [untagged("ch_legacy")]) }),
    class: "QUARANTINE",
    reasons: [/untagged charge ch_legacy .* may be this order's charge/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "one confirmed charge and an untagged one that matches too",
    evidence: evidence({
      ...charged(charge("ch_1")),
      untaggedCharges: reachableEvidence("untaggedCharges", [untagged("ch_legacy")]),
    }),
    class: "QUARANTINE",
    reasons: [/untagged charge ch_legacy/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
  },
  {
    name: "the one charge's amount does not match the order",
    evidence: evidence(charged(charge("ch_1", { amount_cents: 1299 }))),
    class: "QUARANTINE",
    reasons: [/ch_1 is \$12\.99 but the order is \$49\.99/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
  },
  {
    name: "the one charge is another customer's",
    evidence: evidence(charged(charge("ch_1", { customer: "cus_grace" }))),
    class: "QUARANTINE",
    reasons: [/ch_1 is from cus_grace but the order is cus_ada's/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
  },
  {
    name: "payments and its search API both down",
    evidence: evidence({ payments: PAYMENTS_DOWN, paymentsSearch: SEARCH_DOWN, untaggedCharges: SCAN_DOWN }),
    class: "QUARANTINE",
    reasons: [/list API .* unreachable/, /search API .* unreachable too/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "list API down and the lagging search API shows a charge",
    evidence: evidence({ payments: PAYMENTS_DOWN, paymentsSearch: reachableEvidence("paymentsSearch", [charge("ch_1")]) }),
    class: "QUARANTINE",
    reasons: [/search API shows charge ch_1 that the list API cannot confirm/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "the search API shows a charge the consistent list API does not",
    evidence: evidence({ paymentsSearch: reachableEvidence("paymentsSearch", [charge("ch_ghost")]) }),
    class: "QUARANTINE",
    reasons: [/ch_ghost that the consistent list API does not/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "the only charge was refunded",
    evidence: evidence(charged(charge("ch_1", { status: "refunded" }))),
    class: "QUARANTINE",
    reasons: [/ch_1 for the order was refunded/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "one live charge next to a refunded one",
    evidence: evidence(charged(charge("ch_0", { status: "refunded" }), charge("ch_1"))),
    class: "QUARANTINE",
    reasons: [/ch_0 for the order was refunded/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"] },
  },
  {
    name: "no charge, but the saga sent keys an hour ago",
    evidence: evidence({ auditLog: reachableEvidence("auditLog", [auditEvent(1, SAGA_ACTOR, "2026-01-01T23:00:00.000Z")]) }),
    class: "QUARANTINE",
    reasons: [/afterlife-omega sent idempotency keys .* inside their window of 24 hours/],
    confirmedSteps: { reserve: ["res_1"] },
  },
  {
    name: "charged, but no live stock reservation",
    evidence: evidence({
      ...charged(charge("ch_1")),
      inventory: reachableEvidence("inventory", [reservation("res_1", "released")]),
    }),
    class: "QUARANTINE",
    reasons: [/charged but holds no live stock reservation/],
    confirmedSteps: { charge: ["ch_1"] },
  },
  {
    name: "charged, with stock reserved twice",
    evidence: evidence({
      ...charged(charge("ch_1")),
      inventory: reachableEvidence("inventory", [reservation("res_1"), reservation("res_2")]),
    }),
    class: "QUARANTINE",
    reasons: [/2 live stock reservations \(res_1, res_2\)/],
    confirmedSteps: { reserve: ["res_1", "res_2"], charge: ["ch_1"] },
  },
  {
    name: "not charged, with stock reserved twice",
    evidence: evidence({ inventory: reachableEvidence("inventory", [reservation("res_1"), reservation("res_2")]) }),
    class: "QUARANTINE",
    reasons: [/2 live stock reservations/],
    confirmedSteps: { reserve: ["res_1", "res_2"] },
  },
  {
    name: "charged once and shipped twice",
    evidence: evidence({
      ...charged(charge("ch_1")),
      shipping: reachableEvidence("shipping", [shipment("shp_1"), shipment("shp_2")]),
    }),
    class: "QUARANTINE",
    reasons: [/2 live shipments \(shp_1, shp_2\)/],
    confirmedSteps: { reserve: ["res_1"], charge: ["ch_1"], shipment: ["shp_1", "shp_2"] },
  },
  {
    name: "shipped and emailed with no charge",
    evidence: evidence({
      shipping: reachableEvidence("shipping", [shipment("shp_1")]),
      mail: reachableEvidence("mail", [message("msg_1")]),
    }),
    class: "QUARANTINE",
    reasons: [/shipment shp_1 is booked but the order has no charge/, /email msg_1 was sent but the order has no charge/],
    confirmedSteps: { reserve: ["res_1"], shipment: ["shp_1"], email: ["msg_1"] },
  },
  {
    name: "charged once, but inventory is unreachable",
    evidence: evidence({
      ...charged(charge("ch_1")),
      inventory: unreachableEvidence("inventory", "fetch failed (ECONNREFUSED)"),
    }),
    class: "QUARANTINE",
    reasons: [/inventory reservations .* unreachable: fetch failed \(ECONNREFUSED\)/],
    confirmedSteps: { charge: ["ch_1"] },
  },
  {
    name: "not charged, but the audit log and the untagged scan are unreachable",
    evidence: evidence({
      auditLog: unreachableEvidence("auditLog", "database is not open"),
      untaggedCharges: SCAN_DOWN,
    }),
    class: "QUARANTINE",
    reasons: [/shop audit log .* unreachable: database is not open/, /untagged charges .* unreachable/],
    confirmedSteps: { reserve: ["res_1"] },
  },
];

function assertReasons(actual: readonly string[], expected: readonly RegExp[]): void {
  for (const pattern of expected) {
    assert.ok(
      actual.some((reason) => pattern.test(reason)),
      `no reason matches ${pattern}:\n${actual.join("\n")}`,
    );
  }
}

describe("classify", () => {
  for (const testCase of CASES) {
    it(`${testCase.name} -> ${testCase.class}`, () => {
      const result = classify(ORDER, testCase.evidence);
      assert.equal(result.class, testCase.class, result.reasons.join("\n"));
      assert.ok(result.reasons.length > 0, "every decision has a reason");
      assertReasons(result.reasons, testCase.reasons);
      assert.deepEqual(result.confirmedSteps, testCase.confirmedSteps);
    });
  }

  it("has at least one case for every class", () => {
    const covered = new Set(CASES.map((testCase) => testCase.class));
    assert.deepEqual([...CORONER_CLASSES].filter((name) => !covered.has(name)), []);
  });

  it("evaluates the table top to bottom: two charges reconcile even when the payments search is down", () => {
    const result = classify(ORDER, evidence({ ...charged(charge("ch_1"), charge("ch_2")), paymentsSearch: SEARCH_DOWN }));
    assert.equal(result.class, "RECONCILE");
  });

  it("keeps an idempotency key open for exactly its TTL", () => {
    const sentAt = (age: number): Evidence =>
      evidence({
        keyTtlMs: HOUR,
        auditLog: reachableEvidence("auditLog", [
          auditEvent(1, SAGA_ACTOR, new Date(Date.parse(GATHERED_AT) - age).toISOString()),
        ]),
      });
    assert.equal(classify(ORDER, sentAt(HOUR - 1)).class, "QUARANTINE");
    assert.equal(classify(ORDER, sentAt(HOUR)).class, "SAFE_EXECUTE");
    const safe = classify(ORDER, sentAt(HOUR));
    assertReasons(safe.reasons, [/no idempotency key for the order was sent in the last 1 hour$/]);
  });

  it("keeps the Resurrector's keys open too, so a half-done recovery is never re-run with fresh keys", () => {
    assert.deepEqual(KEYED_ACTORS, [SAGA_ACTOR, RESURRECTOR_ACTOR]);
    const fenced = (age: number): Evidence =>
      evidence({
        auditLog: reachableEvidence("auditLog", [
          { ...auditEvent(1, RESURRECTOR_ACTOR, new Date(Date.parse(GATHERED_AT) - age).toISOString()), event: "fenced" },
        ]),
      });
    const open = classify(ORDER, fenced(HOUR));
    assert.equal(open.class, "QUARANTINE");
    assertReasons(open.reasons, [/^resurrector sent idempotency keys for the order \(audit event fenced at .*\), still inside their window of 24 hours$/]);
    assert.equal(classify(ORDER, fenced(DAY)).class, "SAFE_EXECUTE");
  });

  it("is pure: the same input gives the same answer, and nothing is changed", () => {
    const input = evidence({
      ...charged(charge("ch_1")),
      untaggedCharges: reachableEvidence("untaggedCharges", [untagged("ch_legacy")]),
    });
    const before = structuredClone(input);
    const order = structuredClone(ORDER);
    assert.deepEqual(classify(order, input), classify(order, input));
    assert.deepEqual(input, before);
    assert.deepEqual(order, ORDER);
  });

  it("refuses evidence gathered for another order", () => {
    assert.throws(() => classify({ ...ORDER, id: "ord_2" }, evidence()), /evidence for ord_1 cannot classify ord_2/);
  });
});

describe("aftercare", () => {
  const FINISHED_AT = "2026-01-01T00:05:00.000Z";
  const LATE_AT = "2026-01-01T00:10:00.000Z";
  const DONE: Order = { ...ORDER, status: "DONE" };

  /** What an order the Resurrector finished looks like: one of each effect, all before it finished. */
  function finished(changes: Partial<Evidence> = {}): Evidence {
    return evidence({
      ...charged(charge("ch_1")),
      shipping: reachableEvidence("shipping", [shipment("shp_1")]),
      mail: reachableEvidence("mail", [message("msg_1")]),
      ...changes,
    });
  }

  function classified(result: ReturnType<typeof aftercare>): { class: CoronerClass; reasons: string[] } {
    assert.equal(result.status, "found", JSON.stringify(result));
    return result.status === "found" ? result.classification : assert.fail();
  }

  it("finds nothing when there is exactly one of each effect", () => {
    assert.deepEqual(aftercare(DONE, finished(), FINISHED_AT), { status: "ok" });
  });

  it("quarantines a second shipment a late worker booked, naming it against the finish", () => {
    const late = { ...shipment("shp_2"), created_at: LATE_AT };
    const result = classified(
      aftercare(DONE, finished({ shipping: reachableEvidence("shipping", [late, shipment("shp_1")]) }), FINISHED_AT),
    );
    assert.equal(result.class, "QUARANTINE");
    assert.deepEqual(result.reasons, [
      `a late worker acted after recovery: shipment shp_2 booked at ${LATE_AT}, after the Resurrector finished at ${FINISHED_AT}`,
    ]);
  });

  it("quarantines a second email, a second reservation and a late untagged charge", () => {
    const result = classified(
      aftercare(
        DONE,
        finished({
          mail: reachableEvidence("mail", [message("msg_1"), { ...message("msg_2"), sent_at: LATE_AT }]),
          inventory: reachableEvidence("inventory", [reservation("res_1"), { ...reservation("res_2"), created_at: LATE_AT }]),
          untaggedCharges: reachableEvidence("untaggedCharges", [
            { ...untagged("ch_legacy"), created_at: LATE_AT },
            { ...untagged("ch_refunded"), status: "refunded" },
          ]),
        }),
        FINISHED_AT,
      ),
    );
    assert.equal(result.class, "QUARANTINE");
    assertReasons(result.reasons, [
      /^a late worker acted after recovery: stock reservation res_2 taken at 2026-01-01T00:10:00.000Z, after/,
      /^a late worker acted after recovery: email msg_2 sent at 2026-01-01T00:10:00.000Z, after/,
      /^untagged charge ch_legacy \(\$49.99 from cus_ada\) .* may be a second charge; it was made at 2026-01-01T00:10:00.000Z, after/,
    ]);
    assert.ok(!result.reasons.some((reason) => reason.includes("ch_refunded")), "a refunded charge took nothing");
  });

  it("reconciles a second charge, naming it and when it came, and lists the other duplicates too", () => {
    const result = classified(
      aftercare(
        DONE,
        finished({
          ...charged(charge("ch_1"), charge("ch_2", { created_at: LATE_AT })),
          shipping: reachableEvidence("shipping", [shipment("shp_1"), { ...shipment("shp_2"), created_at: LATE_AT }]),
        }),
        FINISHED_AT,
      ),
    );
    assert.equal(result.class, "RECONCILE");
    assert.equal(
      result.reasons[0],
      `a late worker acted after recovery: charge ch_2 ($49.99) made at ${LATE_AT}, after the Resurrector finished at ${FINISHED_AT}`,
    );
    assertReasons(result.reasons, [
      /^the consistent list API confirms 2 live charges for one order the Resurrector finished: ch_1 \(\$49.99\), ch_2/,
      /^keep ch_1, the first; propose refunding ch_2 for a human to approve$/,
      /^a late worker acted after recovery: shipment shp_2/,
    ]);
  });

  it("says when a duplicate came before the Resurrector finished, without blaming a late worker", () => {
    const result = classified(
      aftercare(DONE, finished({ shipping: reachableEvidence("shipping", [shipment("shp_1"), shipment("shp_2")]) }), FINISHED_AT),
    );
    assert.deepEqual(result.reasons, [
      `shipment shp_2 booked at 2026-01-01T00:02:00.000Z, before the Resurrector finished at ${FINISHED_AT}`,
    ]);
  });

  it("quarantines a DONE order missing an effect", () => {
    const result = classified(
      aftercare(DONE, finished({ ...charged(charge("ch_1", { status: "refunded" })), shipping: reachableEvidence("shipping", []) }), FINISHED_AT),
    );
    assert.equal(result.class, "QUARANTINE");
    assert.deepEqual(result.reasons, [
      "the order ended DONE after recovery but the evidence shows no live shipment",
      "the order ended DONE after recovery but the evidence shows no live charge",
    ]);
  });

  it("cannot confirm an order when a source it needs is down, unless what answered already shows a duplicate", () => {
    const mailDown = unreachableEvidence("mail", "fetch failed (ECONNREFUSED)");
    assert.deepEqual(aftercare(DONE, finished({ mail: mailDown, auditLog: unreachableEvidence("auditLog", "x") }), FINISHED_AT), {
      status: "unconfirmed",
      reasons: [`${mailDown.source} unreachable: fetch failed (ECONNREFUSED)`],
    });
    const shippedTwice = finished({
      mail: mailDown,
      shipping: reachableEvidence("shipping", [shipment("shp_1"), { ...shipment("shp_2"), created_at: LATE_AT }]),
    });
    const result = classified(aftercare(DONE, shippedTwice, FINISHED_AT));
    assert.equal(result.class, "QUARANTINE");
    assertReasons(result.reasons, [/shipment shp_2/, /mail outbox .* unreachable/]);
  });

  it("refuses evidence gathered for another order", () => {
    assert.throws(() => aftercare({ ...DONE, id: "ord_2" }, finished(), FINISHED_AT), /cannot look again at ord_2/);
  });
});

describe("rule helpers", () => {
  it("knows the five classes", () => {
    for (const name of CORONER_CLASSES) {
      assert.equal(isCoronerClass(name), true);
    }
    assert.equal(isCoronerClass("resume"), false);
    assert.equal(isCoronerClass(undefined), false);
  });

  it("formats money and durations", () => {
    assert.equal(dollars(4999), "$49.99");
    assert.equal(dollars(5), "$0.05");
    assert.equal(formatDuration(DAY), "24 hours");
    assert.equal(formatDuration(HOUR), "1 hour");
    assert.equal(formatDuration(90 * 60_000), "90 minutes");
    assert.equal(formatDuration(60_000), "1 minute");
    assert.equal(formatDuration(1500), "1500 ms");
  });
});
