import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunningService, LogEntry } from "../kit/http.ts";
import { DEFAULT_KEY_TTL_MS } from "../kit/idempotency.ts";
import { httpCaller, waitFor, type HttpCaller, type Json } from "../kit/testing.ts";
import {
  DEFAULT_DB_PATH,
  DEFAULT_DELIVERY_UNITS,
  DEFAULT_PORT,
  deliveryLogEntry,
  inventoryConfigFromEnv,
  parseStockSeed,
  requireRestockPolicy,
  restockPolicyFromEnv,
  startInventoryFromEnv,
  startInventoryServer,
  STOCK_DELIVERED_EVENT,
} from "./server.ts";
import { DEFAULT_SEED, getReservation, openInventoryDb } from "./store.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const TTL = 60_000;

describe("inventory server", () => {
  let dir: string;
  let service: RunningService;
  let http: HttpCaller;
  let nowMs: number;

  const lamp = { order_id: "ord_1", sku: "SKU-LAMP", quantity: 2 };

  async function stock(sku: string): Promise<Json> {
    return (await (await http.get(`/stock/${sku}`)).json()) as Json;
  }

  async function reserve(body: unknown, headers: Record<string, string> = {}): Promise<Json> {
    return (await (await http.post("/reservations", body, headers)).json()) as Json;
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-inventory-"));
    nowMs = START;
    service = await startInventoryServer({
      port: 0,
      dbPath: join(dir, "inventory.db"),
      clock: () => new Date(nowMs),
      keyTtlMs: TTL,
      seed: { "SKU-LAMP": 5, "SKU-MUG": 0 },
      log: () => {},
    });
    http = httpCaller(service.url);
  });

  afterEach(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("answers GET /health", async () => {
    assert.deepEqual(await (await http.get("/health")).json(), { ok: true, service: "inventory" });
  });

  it("reserves stock and lists the reservation by order", async () => {
    const response = await http.post("/reservations", lamp);
    assert.equal(response.status, 201);
    const created = (await response.json()) as Json;
    assert.match(String(created.id), /^res_[A-Za-z0-9]{12}$/);
    assert.deepEqual(created, {
      id: created.id,
      order_id: "ord_1",
      sku: "SKU-LAMP",
      quantity: 2,
      status: "reserved",
      created_at: "2026-01-01T00:00:00.000Z",
      released_at: null,
    });
    assert.deepEqual(await http.list("/reservations?order_id=ord_1"), [created]);
    assert.deepEqual(await http.list("/reservations?order_id=ord_2"), []);
    assert.deepEqual(await stock("SKU-LAMP"), { sku: "SKU-LAMP", initial: 5, available: 3, reserved: 2 });
    assert.deepEqual(await http.list("/stock"), [
      { sku: "SKU-LAMP", initial: 5, available: 3, reserved: 2 },
      { sku: "SKU-MUG", initial: 0, available: 0, reserved: 0 },
    ]);
  });

  it("answers 409 when out of stock and takes nothing", async () => {
    await reserve({ ...lamp, quantity: 5 });
    const response = await http.post("/reservations", { ...lamp, order_id: "ord_2", quantity: 1 });
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), { error: "out_of_stock" });
    assert.equal((await http.post("/reservations", { ...lamp, sku: "SKU-MUG" })).status, 409);
    assert.deepEqual(await http.list("/reservations?order_id=ord_2"), []);
    assert.equal((await stock("SKU-LAMP")).available, 0);
  });

  it("answers 404 for an unknown SKU", async () => {
    const response = await http.post("/reservations", { ...lamp, sku: "SKU-NONE" });
    assert.equal(response.status, 404);
    assert.deepEqual(await response.json(), { error: "sku_not_found" });
    assert.equal((await http.get("/stock/SKU-NONE")).status, 404);
  });

  it("releases a reservation once and puts its stock back", async () => {
    const created = await reserve(lamp);
    nowMs = START + 1000;
    const response = await http.post(`/reservations/${String(created.id)}/release`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ...created,
      status: "released",
      released_at: "2026-01-01T00:00:01.000Z",
    });
    assert.deepEqual(await stock("SKU-LAMP"), { sku: "SKU-LAMP", initial: 5, available: 5, reserved: 0 });

    const again = await http.post(`/reservations/${String(created.id)}/release`, {});
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: "reservation_already_released" });
    assert.equal((await stock("SKU-LAMP")).available, 5);

    const missing = await http.post("/reservations/res_missing/release");
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: "reservation_not_found" });
  });

  describe("idempotency keys", () => {
    it("replays a reservation sent again with the same key", async () => {
      const first = await http.post("/reservations", lamp, { "Idempotency-Key": "reserve-stock:ord_1" });
      const second = await http.post("/reservations", lamp, { "Idempotency-Key": "reserve-stock:ord_1" });
      assert.equal(second.status, 201);
      assert.equal(second.headers.get("idempotent-replayed"), "true");
      assert.deepEqual(await second.json(), await first.json());
      assert.equal((await http.list("/reservations")).length, 1);
      assert.equal((await stock("SKU-LAMP")).available, 3);
    });

    it("refuses a key reused with a different body, and expires keys after the TTL", async () => {
      await reserve(lamp, { "Idempotency-Key": "k" });
      const reused = await http.post("/reservations", { ...lamp, quantity: 1 }, { "Idempotency-Key": "k" });
      assert.equal(reused.status, 400);
      assert.deepEqual(await reused.json(), { error: "idempotency_key_reused" });
      nowMs = START + TTL;
      assert.equal((await http.post("/reservations", lamp, { "Idempotency-Key": "k" })).status, 201);
      assert.equal((await http.list("/reservations")).length, 2);
    });

    it("replays a release, including its 409 for an out-of-stock reservation", async () => {
      const created = await reserve(lamp);
      const path = `/reservations/${String(created.id)}/release`;
      const first = await http.post(path, undefined, { "Idempotency-Key": "release:ord_1" });
      const second = await http.post(path, undefined, { "Idempotency-Key": "release:ord_1" });
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.equal(second.headers.get("idempotent-replayed"), "true");

      const outOfStock = { ...lamp, quantity: 99 };
      await reserve(outOfStock, { "Idempotency-Key": "big" });
      const replayed = await http.post("/reservations", outOfStock, { "Idempotency-Key": "big" });
      assert.equal(replayed.status, 409);
      assert.equal(replayed.headers.get("idempotent-replayed"), "true");
    });
  });

  it("answers 503 on every non-admin endpoint while down", async () => {
    const down = await http.post("/admin/outage", { down: true });
    assert.deepEqual(await down.json(), { down: true });
    for (const response of [
      await http.post("/reservations", lamp),
      await http.post("/reservations/res_x/release"),
      await http.get("/reservations?order_id=ord_1"),
      await http.get("/stock/SKU-LAMP"),
      await http.get("/health"),
    ]) {
      assert.equal(response.status, 503);
    }
    await http.post("/admin/outage", { down: false });
    assert.deepEqual(await http.list("/reservations"), []);
    assert.equal((await stock("SKU-LAMP")).available, 5);
  });

  it("commits a held reservation, then replies only once released", async () => {
    const pending = http.post("/reservations", lamp, { "X-Hold-Reply": "after-reserve" });
    await waitFor(async () => (await http.heldTokens()).includes("after-reserve"));
    const committed = await http.list("/reservations?order_id=ord_1");
    assert.equal(committed.length, 1);
    await http.post("/admin/release", { token: "after-reserve" });
    const response = await pending;
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), committed[0]);
  });

  it("holds a release too", async () => {
    const created = await reserve(lamp);
    const pending = http.post(`/reservations/${String(created.id)}/release`, {}, { "X-Hold-Reply": "r" });
    await waitFor(async () => (await http.heldTokens()).includes("r"));
    assert.equal((await stock("SKU-LAMP")).available, 5);
    await http.post("/admin/release", { token: "r" });
    assert.equal((await pending).status, 200);
  });

  it("refuses malformed reservations", async () => {
    const bodies = [
      {},
      { ...lamp, quantity: 0 },
      { ...lamp, quantity: 1.5 },
      { ...lamp, quantity: "2" },
      { ...lamp, sku: "" },
      { ...lamp, order_id: 1 },
      { ...lamp, extra: true },
      [lamp],
    ];
    for (const body of bodies) {
      const response = await http.post("/reservations", body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(((await response.json()) as Json).error, "invalid_request");
    }
    assert.equal((await http.post("/reservations/res_x/release", { why: 1 })).status, 400);
    assert.equal((await http.get("/reservations?order_id=")).status, 400);
    assert.deepEqual(await http.list("/reservations"), []);
  });
});

describe("inventory seed and settings", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-inventory-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("parses INVENTORY_SEED, defaulting to three SKUs of 1000", () => {
    assert.deepEqual(parseStockSeed(undefined), DEFAULT_SEED);
    assert.deepEqual(parseStockSeed(" "), DEFAULT_SEED);
    assert.equal(Object.keys(DEFAULT_SEED).length, 3);
    assert.ok(Object.values(DEFAULT_SEED).every((quantity) => quantity === 1000));
    assert.deepEqual(parseStockSeed('{"A": 1, "B": 0}'), { A: 1, B: 0 });
    for (const text of ["{", "[1]", '{"A": -1}', '{"A": 1.5}', '{"": 1}', '"x"']) {
      assert.throws(() => parseStockSeed(text), /INVENTORY_SEED/, text);
    }
  });

  it("seeds only SKUs the database lacks, so a restart keeps stock", async () => {
    const dbPath = join(dir, "inventory.db");
    const first = await startInventoryServer({ port: 0, dbPath, seed: { A: 3 }, log: () => {} });
    const reserved = await httpCaller(first.url).post("/reservations", {
      order_id: "o",
      sku: "A",
      quantity: 1,
    });
    const id = String(((await reserved.json()) as Json).id);
    await first.close();

    const second = await startInventoryServer({ port: 0, dbPath, seed: { A: 3, B: 2 }, log: () => {} });
    try {
      const http = httpCaller(second.url);
      assert.deepEqual(await http.list("/stock"), [
        { sku: "A", initial: 3, available: 2, reserved: 1 },
        { sku: "B", initial: 2, available: 2, reserved: 0 },
      ]);
    } finally {
      await second.close();
    }
    const db = openInventoryDb(dbPath);
    assert.equal(getReservation(db, id)?.status, "reserved");
    assert.equal(getReservation(db, "res_missing"), undefined);
    db.close();
  });

  it("uses the default seed and refuses a bad one", async () => {
    const service = await startInventoryServer({ port: 0, dbPath: join(dir, "d.db"), log: () => {} });
    try {
      assert.equal((await httpCaller(service.url).list("/stock")).length, 3);
    } finally {
      await service.close();
    }
    await assert.rejects(
      startInventoryServer({ port: 0, dbPath: join(dir, "bad.db"), seed: { A: -1 } }),
      /INVENTORY_SEED/,
    );
  });

  it("reads its settings from the environment", () => {
    assert.deepEqual(inventoryConfigFromEnv({}), {
      port: DEFAULT_PORT,
      dbPath: DEFAULT_DB_PATH,
      keyTtlMs: DEFAULT_KEY_TTL_MS,
      seed: DEFAULT_SEED,
    });
    const env = { PORT: "5", INVENTORY_DB: "/i.db", INVENTORY_KEY_TTL_MS: "1", INVENTORY_SEED: '{"Z":2}' };
    assert.deepEqual(inventoryConfigFromEnv(env), { port: 5, dbPath: "/i.db", keyTtlMs: 1, seed: { Z: 2 } });
  });

  it("reads INVENTORY_RESTOCK_BELOW and INVENTORY_DELIVERY_UNITS: no deliveries unless the mark is set, 1000 units by default", () => {
    assert.equal(DEFAULT_DELIVERY_UNITS, 1000);
    assert.equal(restockPolicyFromEnv({}), undefined);
    assert.equal(restockPolicyFromEnv({ INVENTORY_RESTOCK_BELOW: "  " }), undefined, "blank is unset");
    assert.equal(restockPolicyFromEnv({ INVENTORY_DELIVERY_UNITS: "250" }), undefined, "units alone turn nothing on");
    assert.deepEqual(restockPolicyFromEnv({ INVENTORY_RESTOCK_BELOW: "100" }), { below: 100, units: 1000 });
    assert.deepEqual(restockPolicyFromEnv({ INVENTORY_RESTOCK_BELOW: " 100 ", INVENTORY_DELIVERY_UNITS: "" }), { below: 100, units: 1000 });
    assert.deepEqual(restockPolicyFromEnv({ INVENTORY_RESTOCK_BELOW: "5", INVENTORY_DELIVERY_UNITS: "250" }), { below: 5, units: 250 });
    assert.deepEqual(inventoryConfigFromEnv({ INVENTORY_RESTOCK_BELOW: "100" }).restock, { below: 100, units: 1000 });
    assert.equal(Object.hasOwn(inventoryConfigFromEnv({}), "restock"), false);
  });

  it("refuses a zero, negative or non-number mark or delivery size, naming the setting, even with deliveries off", () => {
    for (const bad of ["0", "-1", "abc", "1.5", "1e3", "0x10", "+5"]) {
      const below = { INVENTORY_RESTOCK_BELOW: bad };
      const message = (name: string) => (error: unknown) => error instanceof RangeError && error.message === `${name} must be a positive integer, got ${bad}`;
      assert.throws(() => restockPolicyFromEnv(below), message("INVENTORY_RESTOCK_BELOW"), bad);
      assert.throws(() => inventoryConfigFromEnv(below), message("INVENTORY_RESTOCK_BELOW"), bad);
      assert.throws(() => restockPolicyFromEnv({ INVENTORY_DELIVERY_UNITS: bad }), message("INVENTORY_DELIVERY_UNITS"), bad);
      assert.throws(
        () => restockPolicyFromEnv({ INVENTORY_RESTOCK_BELOW: "100", INVENTORY_DELIVERY_UNITS: bad }),
        message("INVENTORY_DELIVERY_UNITS"),
        bad,
      );
    }
    assert.deepEqual(requireRestockPolicy({ below: 1, units: 1 }), { below: 1, units: 1 });
    assert.throws(() => requireRestockPolicy({ below: 0, units: 10 }), RangeError);
    assert.throws(() => requireRestockPolicy({ below: 10, units: 2.5 }), RangeError);
  });

  it("delivers before a reservation through HTTP when the stock is low, logs stock_delivered once, and never on a replay", async () => {
    const dbPath = join(dir, "restock", "inventory.db");
    const logs: LogEntry[] = [];
    const service = await startInventoryFromEnv(
      { PORT: "0", INVENTORY_DB: dbPath, INVENTORY_SEED: '{"Q":3}', INVENTORY_RESTOCK_BELOW: "5", INVENTORY_DELIVERY_UNITS: "20" },
      (entry) => logs.push(entry),
    );
    try {
      const http = httpCaller(service.url);
      const order = { order_id: "o", sku: "Q", quantity: 2 };
      assert.equal((await http.post("/reservations", order, { "Idempotency-Key": "reserve:o" })).status, 201);
      const replayed = await http.post("/reservations", order, { "Idempotency-Key": "reserve:o" });
      assert.equal(replayed.headers.get("idempotent-replayed"), "true");
      assert.equal((await http.post("/reservations", { ...order, order_id: "p" })).status, 201);
      const delivered = logs.filter((entry) => entry.event === STOCK_DELIVERED_EVENT);
      assert.deepEqual(delivered, [{ service: "inventory", event: "stock_delivered", sku: "Q", units: 20, available: 23 }]);
      assert.deepEqual(await http.list("/stock"), [{ sku: "Q", initial: 23, available: 19, reserved: 4 }]);
    } finally {
      await service.close();
    }
    assert.deepEqual(deliveryLogEntry({ sku: "A", units: 1, available: 2 }), {
      service: "inventory",
      event: "stock_delivered",
      sku: "A",
      units: 1,
      available: 2,
    });
  });

  it("delivers nothing without a restock policy, whatever the environment says, and refuses a bad policy", async () => {
    const logs: LogEntry[] = [];
    const before = process.env.INVENTORY_RESTOCK_BELOW;
    process.env.INVENTORY_RESTOCK_BELOW = "100";
    try {
      const service = await startInventoryServer({ port: 0, dbPath: join(dir, "off.db"), seed: { Q: 1 }, log: (entry) => logs.push(entry) });
      try {
        const http = httpCaller(service.url);
        assert.equal((await http.post("/reservations", { order_id: "o", sku: "Q", quantity: 1 })).status, 201);
        assert.equal((await http.post("/reservations", { order_id: "p", sku: "Q", quantity: 1 })).status, 409);
        assert.deepEqual(await http.list("/stock"), [{ sku: "Q", initial: 1, available: 0, reserved: 1 }]);
      } finally {
        await service.close();
      }
    } finally {
      if (before === undefined) {
        delete process.env.INVENTORY_RESTOCK_BELOW;
      } else {
        process.env.INVENTORY_RESTOCK_BELOW = before;
      }
    }
    assert.equal(logs.filter((entry) => entry.event === STOCK_DELIVERED_EVENT).length, 0);
    await assert.rejects(
      startInventoryServer({ port: 0, dbPath: join(dir, "bad-policy.db"), restock: { below: -1, units: 10 }, log: () => {} }),
      RangeError,
    );
  });

  it("starts from the environment and logs where it listens", async () => {
    const dbPath = join(dir, "nested", "inventory.db");
    const logs: LogEntry[] = [];
    const service = await startInventoryFromEnv(
      { PORT: "0", INVENTORY_DB: dbPath, INVENTORY_SEED: '{"Q":1}' },
      (entry) => logs.push(entry),
    );
    try {
      assert.ok(existsSync(dbPath));
      assert.deepEqual(logs, [{ service: "inventory", event: "listening", url: service.url, db: dbPath }]);
      assert.deepEqual(await httpCaller(service.url).list("/stock"), [
        { sku: "Q", initial: 1, available: 1, reserved: 0 },
      ]);
    } finally {
      await service.close();
    }
  });
});
