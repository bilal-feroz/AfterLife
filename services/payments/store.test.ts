import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  findIdempotencyKey,
  getCharge,
  inTransaction,
  insertCharge,
  isChargeStatus,
  listCharges,
  markRefunded,
  newChargeId,
  openPaymentsDb,
  saveIdempotencyKey,
  type NewCharge,
} from "./store.ts";

function newCharge(id: string, overrides: Partial<NewCharge> = {}): NewCharge {
  return {
    id,
    amountCents: 4999,
    customer: "cus_ada",
    orderId: "ord_1",
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("payments store", () => {
  let dir: string;
  let dbPath: string;
  let db: DatabaseSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-payments-store-"));
    dbPath = join(dir, "payments.db");
    db = openPaymentsDb(dbPath);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  describe("openPaymentsDb", () => {
    it("turns WAL on and creates both tables", () => {
      const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      assert.equal(mode.journal_mode, "wal");
      const names = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((row) => row.name);
      assert.ok(names.includes("charges"));
      assert.ok(names.includes("idempotency_keys"));
    });

    it("reopens an existing database without losing data", () => {
      insertCharge(db, newCharge("ch_1"));
      db.close();
      db = openPaymentsDb(dbPath);
      assert.equal(getCharge(db, "ch_1")?.id, "ch_1");
    });
  });

  describe("newChargeId", () => {
    it("is ch_ plus 12 letters or digits, and differs each time", () => {
      const ids = new Set(Array.from({ length: 50 }, () => newChargeId()));
      assert.equal(ids.size, 50);
      for (const id of ids) {
        assert.match(id, /^ch_[A-Za-z0-9]{12}$/);
      }
    });
  });

  describe("charges", () => {
    it("stores a succeeded charge with its order id in metadata", () => {
      const expected = {
        id: "ch_1",
        amount_cents: 4999,
        customer: "cus_ada",
        metadata: { order_id: "ord_1" },
        status: "succeeded",
        created_at: "2026-01-01T00:00:00.000Z",
      };
      assert.deepEqual(insertCharge(db, newCharge("ch_1")), expected);
      assert.deepEqual(getCharge(db, "ch_1"), expected);
    });

    it("keeps metadata empty for an untagged charge", () => {
      assert.deepEqual(insertCharge(db, newCharge("ch_1", { orderId: null })).metadata, {});
    });

    it("returns undefined for an unknown charge", () => {
      assert.equal(getCharge(db, "ch_missing"), undefined);
    });

    it("rejects a duplicate id", () => {
      insertCharge(db, newCharge("ch_1"));
      assert.throws(() => insertCharge(db, newCharge("ch_1")), /UNIQUE constraint failed/);
    });

    it("refuses to read a row whose status was corrupted", () => {
      insertCharge(db, newCharge("ch_1"));
      db.exec("PRAGMA ignore_check_constraints = ON");
      db.prepare("UPDATE charges SET status = 'lost' WHERE id = ?").run("ch_1");
      assert.throws(() => getCharge(db, "ch_1"), /unknown status lost/);
    });

    it("knows the two statuses", () => {
      assert.equal(isChargeStatus("succeeded"), true);
      assert.equal(isChargeStatus("refunded"), true);
      assert.equal(isChargeStatus("pending"), false);
    });
  });

  describe("listCharges", () => {
    beforeEach(() => {
      insertCharge(db, newCharge("ch_b", { createdAt: "2026-01-01T00:00:01.000Z" }));
      insertCharge(db, newCharge("ch_a", { createdAt: "2026-01-01T00:00:00.000Z" }));
      insertCharge(
        db,
        newCharge("ch_c", {
          customer: "cus_bob",
          orderId: null,
          createdAt: "2026-01-01T00:00:01.000Z",
        }),
      );
    });

    const ids = (filter?: Parameters<typeof listCharges>[1]) =>
      listCharges(db, filter).map((charge) => charge.id);

    it("lists every charge, oldest first and then in insert order", () => {
      assert.deepEqual(ids(), ["ch_a", "ch_b", "ch_c"]);
    });

    it("filters by order, customer and creation cut-off together", () => {
      assert.deepEqual(ids({ orderId: "ord_1" }), ["ch_a", "ch_b"]);
      assert.deepEqual(ids({ customer: "cus_bob" }), ["ch_c"]);
      assert.deepEqual(ids({ createdAtOrBefore: "2026-01-01T00:00:00.999Z" }), ["ch_a"]);
      assert.deepEqual(ids({ createdAtOrBefore: "2026-01-01T00:00:01.000Z" }), [
        "ch_a",
        "ch_b",
        "ch_c",
      ]);
      assert.deepEqual(ids({ orderId: "ord_1", customer: "cus_bob" }), []);
    });
  });

  describe("markRefunded", () => {
    it("refunds a succeeded charge once", () => {
      insertCharge(db, newCharge("ch_1"));
      assert.equal(markRefunded(db, "ch_1")?.status, "refunded");
      assert.equal(getCharge(db, "ch_1")?.status, "refunded");
      assert.equal(markRefunded(db, "ch_1"), undefined);
    });

    it("returns undefined for an unknown charge", () => {
      assert.equal(markRefunded(db, "ch_missing"), undefined);
    });
  });

  describe("idempotency keys", () => {
    const record = {
      key: "k",
      requestHash: "hash-1",
      response: { status: 201, body: { id: "ch_1" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    };

    it("saves and finds a key's first response", () => {
      assert.equal(findIdempotencyKey(db, "k"), undefined);
      saveIdempotencyKey(db, record);
      assert.deepEqual(findIdempotencyKey(db, "k"), record);
    });

    it("overwrites an existing key", () => {
      saveIdempotencyKey(db, record);
      const renewed = {
        ...record,
        requestHash: "hash-2",
        response: { status: 400, body: { error: "x" } },
        createdAt: "2026-01-02T00:00:00.000Z",
      };
      saveIdempotencyKey(db, renewed);
      assert.deepEqual(findIdempotencyKey(db, "k"), renewed);
    });
  });

  describe("inTransaction", () => {
    it("commits the work and returns its result", () => {
      const result = inTransaction(db, () => insertCharge(db, newCharge("ch_1")).id);
      assert.equal(result, "ch_1");
      assert.equal(getCharge(db, "ch_1")?.id, "ch_1");
    });

    it("rolls everything back when the work throws", () => {
      assert.throws(
        () =>
          inTransaction(db, () => {
            insertCharge(db, newCharge("ch_1"));
            throw new Error("boom");
          }),
        /boom/,
      );
      assert.equal(getCharge(db, "ch_1"), undefined);
      assert.equal(inTransaction(db, () => "next"), "next");
    });
  });
});
