import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { functionModel } from "@future-agi/omega-core/testing";
import { MAX_HOLD_MS } from "../../chaos/crashpoints.ts";
import type { LogEntry } from "../../services/kit/http.ts";
import type { ServiceClients } from "../../shop/clients.ts";
import { resetClock, setClock } from "../../shop/clock.ts";
import type { DatabaseSync } from "node:sqlite";
import {
  getOrder,
  insertOrder,
  listEvents,
  openShopDb,
  recordEvent,
  setStatus,
  type NewOrder,
} from "../../shop/db.ts";
import { startShopFixture, type ShopFixture } from "../../shop/testing.ts";
import { RESURRECTED_EVENT, RESURRECTOR_ACTOR } from "../actors.ts";
import { coronerModel, fallbackExplanation } from "./explain.ts";
import type { ManifestEntry } from "./manifest.ts";
import {
  CORONER_NAME,
  DEFAULT_STUCK_AFTER_MS,
  FETCH_CONNECT_TIMEOUT_MS,
  FETCH_HEADERS_TIMEOUT_MS,
  findResurrectedOrders,
  findStuckOrders,
  LEGACY_CALLS_AFTER_LAST_WRITE,
  LEGACY_REACH_MS,
  nightOf,
  STUCK_AFTER_ENV,
  stuckAfterMs,
  sweep,
  windowStart,
} from "./sweep.ts";

const START = Date.parse("2020-01-01T00:00:00.000Z");
const MINUTE = 60_000;
const NIGHT = "2026-12-18";

function newOrder(id: string, customer: string): NewOrder {
  return { id, customer, sku: "SKU-LAMP", quantity: 1, amountCents: 4999, address: "1 Main Street" };
}

function explainedByRules(entry: ManifestEntry | undefined): void {
  assert.ok(entry !== undefined);
  const { explanation, ...decision } = entry;
  assert.equal(explanation, fallbackExplanation(decision));
}

describe("sweep", () => {
  let fixture: ShopFixture;
  let nowMs: number;
  let logs: LogEntry[];
  const log = (entry: LogEntry): void => {
    logs.push(entry);
  };

  /** Insert an order left PROCESSING, last written `ageMs` before START. */
  function stuckOrder(id: string, customer: string, ageMs = 30 * MINUTE): void {
    nowMs = START - ageMs;
    insertOrder(fixture.db, newOrder(id, customer));
    setStatus(fixture.db, id, "PROCESSING");
    nowMs = START;
  }

  async function reserve(orderId: string): Promise<string> {
    return (await fixture.clients.inventory.reserve({ order_id: orderId, sku: "SKU-LAMP", quantity: 1 })).id;
  }

  async function charge(customer: string, orderId?: string): Promise<string> {
    const metadata = orderId === undefined ? undefined : { order_id: orderId };
    return (await fixture.clients.payments.createCharge({ amount_cents: 4999, customer, metadata })).charge.id;
  }

  /** Insert an order the Resurrector finished `ageMs` before START: DONE, with its `resurrected` event. */
  function resurrectedOrder(id: string, customer: string, ageMs = 10 * MINUTE): string {
    nowMs = START - ageMs - MINUTE;
    insertOrder(fixture.db, { ...newOrder(id, customer), status: "DONE" });
    nowMs = START - ageMs;
    recordEvent(fixture.db, { orderId: id, actor: RESURRECTOR_ACTOR, event: RESURRECTED_EVENT });
    nowMs = START;
    return new Date(START - ageMs).toISOString();
  }

  async function ship(orderId: string): Promise<{ id: string; created_at: string }> {
    return await fixture.clients.shipping.createShipment({ order_id: orderId, address: "1 Main Street" });
  }

  /** Everything the job does for an order, once: stock, charge, shipment and email. Returns the charge id. */
  async function fulfilled(orderId: string, customer: string): Promise<string> {
    await reserve(orderId);
    const chargeId = await charge(customer, orderId);
    await ship(orderId);
    await fixture.clients.mail.sendMessage({ to: `${customer}@example.com`, order_id: orderId, subject: "s", body: "b" });
    return chargeId;
  }

  async function worldState(orderIds: readonly string[]): Promise<unknown> {
    const { payments, inventory, shipping, mail } = fixture.clients;
    return {
      orders: orderIds.map((id) => getOrder(fixture.db, id)),
      events: orderIds.map((id) => listEvents(fixture.db, id)),
      charges: await payments.listCharges(),
      reservations: await inventory.listReservations(),
      shipments: await shipping.listShipments(),
      messages: await mail.listMessages(),
    };
  }

  beforeEach(async () => {
    nowMs = START;
    setClock(() => new Date(nowMs));
    fixture = await startShopFixture();
    logs = [];
  });

  afterEach(async () => {
    await fixture.close();
    resetClock();
  });

  it("classifies every stuck order from its evidence, oldest first, and changes nothing", async () => {
    stuckOrder("ord_resume", "cus_ada");
    const reservationId = await reserve("ord_resume");
    const chargeId = await charge("cus_ada", "ord_resume");
    stuckOrder("ord_safe", "cus_alan");
    await reserve("ord_safe");
    stuckOrder("ord_twice", "cus_edsger");
    await reserve("ord_twice");
    const first = await charge("cus_edsger", "ord_twice");
    const second = await charge("cus_edsger", "ord_twice");
    stuckOrder("ord_untagged", "cus_grace");
    await reserve("ord_untagged");
    const untagged = await charge("cus_grace");
    stuckOrder("ord_recent", "cus_barbara", 2 * MINUTE);
    insertOrder(fixture.db, { ...newOrder("ord_done", "cus_barbara"), status: "DONE" });
    const ids = ["ord_resume", "ord_safe", "ord_twice", "ord_untagged", "ord_recent", "ord_done"];
    const before = await worldState(ids);

    const manifest = await sweep({
      db: fixture.db,
      clients: fixture.clients,
      olderThanMs: 5 * MINUTE,
      night: NIGHT,
      model: coronerModel({}),
      log,
    });

    assert.equal(manifest.night, NIGHT);
    assert.equal(manifest.generatedAt, new Date(START).toISOString());
    assert.deepEqual(
      manifest.entries.map((entry) => [entry.orderId, entry.class]),
      [
        ["ord_resume", "RESUME"],
        ["ord_safe", "SAFE_EXECUTE"],
        ["ord_twice", "RECONCILE"],
        ["ord_untagged", "QUARANTINE"],
      ],
    );
    assert.deepEqual(manifest.counts, { RESUME: 1, SAFE_EXECUTE: 1, WAIT_RECHECK: 0, RECONCILE: 1, QUARANTINE: 1 });
    const [resume, , twice, quarantined] = manifest.entries;
    assert.deepEqual(resume?.confirmedSteps, { reserve: [reservationId], charge: [chargeId] });
    assert.deepEqual(twice?.confirmedSteps.charge, [first, second]);
    assert.ok(quarantined?.reasons.some((reason) => reason.includes(`untagged charge ${untagged}`)));
    for (const entry of manifest.entries) {
      explainedByRules(entry);
      assert.equal(entry.evidence.length, 7);
    }
    assert.deepEqual(
      logs.map((line) => [line.service, line.event, line.order_id ?? line.stuck]),
      [
        [CORONER_NAME, "order_classified", "ord_resume"],
        [CORONER_NAME, "order_classified", "ord_safe"],
        [CORONER_NAME, "order_classified", "ord_twice"],
        [CORONER_NAME, "order_classified", "ord_untagged"],
        [CORONER_NAME, "sweep_finished", 4],
      ],
    );
    assert.deepEqual(await worldState(ids), before, "the Coroner only looks");
  });

  it("waits to recheck when only the lagging search API answers, and quarantines when payments is down", async () => {
    stuckOrder("ord_1", "cus_ada");
    await reserve("ord_1");
    const listDown: ServiceClients = {
      ...fixture.clients,
      payments: {
        ...fixture.clients.payments,
        listCharges: async () => {
          throw new Error("list API timed out");
        },
      },
    };
    const options = { db: fixture.db, olderThanMs: 5 * MINUTE, night: NIGHT, model: coronerModel({}), log };

    const lagging = await sweep({ ...options, clients: listDown });
    assert.equal(lagging.entries[0]?.class, "WAIT_RECHECK");
    explainedByRules(lagging.entries[0]);

    await fixture.clients.payments.setOutage({ down: true });
    const down = await sweep({ ...options, clients: fixture.clients });
    assert.equal(down.entries[0]?.class, "QUARANTINE");
    assert.ok(down.entries[0]?.reasons.some((reason) => reason.includes("unreachable too")));
  });

  it("falls back to the rule-based explanation when the model fails, and logs why", async () => {
    stuckOrder("ord_1", "cus_ada");
    const manifest = await sweep({
      db: fixture.db,
      clients: fixture.clients,
      olderThanMs: 5 * MINUTE,
      night: NIGHT,
      model: functionModel({ respond: () => new Error("model down") }),
      log,
    });
    assert.equal(manifest.entries.length, 1);
    explainedByRules(manifest.entries[0]);
    assert.ok(logs.some((line) => line.event === "explanation_failed" && line.order_id === "ord_1"));
  });

  it("returns an empty manifest when nothing is stuck, for tonight on the shop's clock", async () => {
    stuckOrder("ord_recent", "cus_ada", MINUTE);
    const manifest = await sweep({ db: fixture.db, clients: fixture.clients, olderThanMs: 5 * MINUTE, log });
    assert.equal(manifest.night, "2020-01-01");
    assert.deepEqual(manifest.entries, []);
    assert.deepEqual(manifest.counts, { RESUME: 0, SAFE_EXECUTE: 0, WAIT_RECHECK: 0, RECONCILE: 0, QUARANTINE: 0 });
  });

  it("refuses a bad threshold or night before reading anything", async () => {
    const options = { db: fixture.db, clients: fixture.clients, model: coronerModel({}), log };
    await assert.rejects(sweep({ ...options, olderThanMs: -1 }), RangeError);
    await assert.rejects(sweep({ ...options, olderThanMs: 0, night: "tonight" }), /night must be YYYY-MM-DD/);
    assert.deepEqual(logs, []);
  });

  it("counts an order stuck only after the default threshold, which outlasts any live legacy worker", async () => {
    stuckOrder("ord_maybe_alive", "cus_ada", DEFAULT_STUCK_AFTER_MS - MINUTE);
    stuckOrder("ord_dead", "cus_alan", DEFAULT_STUCK_AFTER_MS + MINUTE);
    const manifest = await sweep({ db: fixture.db, clients: fixture.clients, night: NIGHT, model: coronerModel({}), log });
    assert.deepEqual(
      manifest.entries.map((entry) => entry.orderId),
      ["ord_dead"],
    );
  });

  it("looks again at the orders the Resurrector finished, and lists only those with a duplicate", async () => {
    const fineAt = resurrectedOrder("ord_fine", "cus_ada");
    await fulfilled("ord_fine", "cus_ada");
    const shippedAt = resurrectedOrder("ord_shipped_twice", "cus_alan");
    await fulfilled("ord_shipped_twice", "cus_alan");
    const second = await ship("ord_shipped_twice");
    const chargedAt = resurrectedOrder("ord_charged_twice", "cus_grace");
    const kept = await fulfilled("ord_charged_twice", "cus_grace");
    const extra = await charge("cus_grace", "ord_charged_twice");
    resurrectedOrder("ord_long_ago", "cus_edsger", 25 * 60 * MINUTE);
    await fulfilled("ord_long_ago", "cus_edsger");
    await ship("ord_long_ago");
    stuckOrder("ord_safe", "cus_barbara");
    const ids = ["ord_fine", "ord_shipped_twice", "ord_charged_twice", "ord_long_ago", "ord_safe"];
    const before = await worldState(ids);

    const manifest = await sweep({
      db: fixture.db,
      clients: fixture.clients,
      olderThanMs: 5 * MINUTE,
      night: NIGHT,
      model: coronerModel({}),
      keyTtlMs: 24 * 60 * MINUTE,
      log,
    });

    assert.deepEqual(
      manifest.entries.map((entry) => [entry.orderId, entry.class, entry.aftercare]),
      [
        ["ord_safe", "SAFE_EXECUTE", undefined],
        ["ord_shipped_twice", "QUARANTINE", { resurrectedAt: shippedAt }],
        ["ord_charged_twice", "RECONCILE", { resurrectedAt: chargedAt }],
      ],
    );
    const [, shippedTwice, chargedTwice] = manifest.entries;
    assert.equal(
      shippedTwice?.reasons[0],
      `a late worker acted after recovery: shipment ${second.id} booked at ${second.created_at}, after the Resurrector finished at ${shippedAt}`,
    );
    assert.ok(chargedTwice?.reasons[0]?.startsWith(`a late worker acted after recovery: charge ${extra} ($49.99) made at `));
    assert.ok(chargedTwice?.reasons.includes(`keep ${kept}, the first; propose refunding ${extra} for a human to approve`));
    assert.deepEqual(chargedTwice?.confirmedSteps.charge, [kept, extra]);
    for (const entry of manifest.entries) {
      explainedByRules(entry);
    }
    assert.deepEqual(
      logs.map((line) => [line.event, line.order_id ?? line.stuck, line.aftercare ?? line.resurrected_at]),
      [
        ["order_classified", "ord_safe", undefined],
        ["aftercare_ok", "ord_fine", fineAt],
        ["order_classified", "ord_shipped_twice", true],
        ["order_classified", "ord_charged_twice", true],
        ["sweep_finished", 1, 3],
      ],
    );
    assert.deepEqual(await worldState(ids), before, "aftercare only looks");
  });

  it("logs an aftercare it cannot confirm, and lists nothing for it", async () => {
    resurrectedOrder("ord_fine", "cus_ada");
    await fulfilled("ord_fine", "cus_ada");
    const mailDown: ServiceClients = {
      ...fixture.clients,
      mail: {
        ...fixture.clients.mail,
        listMessages: async () => {
          throw new Error("mail outbox timed out");
        },
      },
    };

    const manifest = await sweep({
      db: fixture.db,
      clients: mailDown,
      olderThanMs: 5 * MINUTE,
      night: NIGHT,
      keyTtlMs: 24 * 60 * MINUTE,
      log,
    });

    assert.deepEqual(manifest.entries, []);
    const unconfirmed = logs.find((line) => line.event === "aftercare_unconfirmed");
    assert.equal(unconfirmed?.order_id, "ord_fine");
    assert.match(String(unconfirmed?.reasons), /mail outbox .* unreachable: mail outbox timed out/);
  });
});

describe("findResurrectedOrders", () => {
  let db: DatabaseSync;

  beforeEach(() => {
    db = openShopDb(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  it("finds DONE orders with a resurrected event in the window, with their latest one", () => {
    for (const id of ["ord_a", "ord_b", "ord_c"]) {
      insertOrder(db, { ...newOrder(id, "cus_ada"), status: id === "ord_c" ? "PROCESSING" : "DONE" });
      recordEvent(db, { orderId: id, actor: RESURRECTOR_ACTOR, event: RESURRECTED_EVENT });
    }
    recordEvent(db, { orderId: "ord_a", actor: RESURRECTOR_ACTOR, event: RESURRECTED_EVENT });
    const [latest] = listEvents(db, "ord_a").slice(-1);

    const found = findResurrectedOrders(db, "2000-01-01T00:00:00.000Z");

    assert.deepEqual(
      found.map((item) => [item.order.id, item.resurrectedAt]),
      [
        ["ord_a", latest?.at],
        ["ord_b", listEvents(db, "ord_b")[0]?.at],
      ],
    );
    assert.deepEqual(findResurrectedOrders(db, "2999-01-01T00:00:00.000Z"), []);
  });

  it("looks back one key window from now", () => {
    assert.equal(windowStart("2026-12-18T12:00:00.000Z", 24 * 60 * MINUTE), "2026-12-17T12:00:00.000Z");
  });
});

describe("the stuck threshold", () => {
  it("outlasts the longest a live legacy worker can act after its last shop write", () => {
    assert.equal(LEGACY_REACH_MS, 4 * (FETCH_CONNECT_TIMEOUT_MS + FETCH_HEADERS_TIMEOUT_MS) + MAX_HOLD_MS);
    assert.equal(LEGACY_REACH_MS, 25 * MINUTE + 40_000);
    assert.ok(DEFAULT_STUCK_AFTER_MS > LEGACY_REACH_MS);
    assert.equal(DEFAULT_STUCK_AFTER_MS, 30 * MINUTE);
  });

  it("counts every service call the legacy job makes after its PROCESSING write", () => {
    const source = readFileSync(new URL("../../shop/jobs/legacy/fulfil-order.ts", import.meta.url), "utf8");
    const afterProcessing = source.slice(source.indexOf('setStatus(db, order.id, "PROCESSING")'));
    const calls = [...afterProcessing.matchAll(/await clients\.\w+\.\w+\(/g)];
    assert.equal(calls.length, LEGACY_CALLS_AFTER_LAST_WRITE);
  });

  it("is CORONER_STUCK_AFTER_MS when set, else the default", () => {
    assert.equal(stuckAfterMs({}), DEFAULT_STUCK_AFTER_MS);
    assert.equal(stuckAfterMs({ [STUCK_AFTER_ENV]: "60000" }), 60_000);
    assert.throws(() => stuckAfterMs({ [STUCK_AFTER_ENV]: "soon" }), RangeError);
  });
});

describe("findStuckOrders and nightOf", () => {
  it("takes the UTC date of an ISO time as the night", () => {
    assert.equal(nightOf("2026-12-18T23:59:59.999Z"), "2026-12-18");
  });

  it("refuses a threshold that is not a non-negative integer", () => {
    assert.throws(() => findStuckOrders({} as never, 1.5, "2026-01-01T00:00:00.000Z"), RangeError);
  });
});
