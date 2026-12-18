import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LogEntry, RunningService } from "../kit/http.ts";
import { DEFAULT_KEY_TTL_MS } from "../kit/idempotency.ts";
import { httpCaller, waitFor, type HttpCaller, type Json } from "../kit/testing.ts";
import {
  DEFAULT_DB_PATH,
  DEFAULT_PORT,
  shippingConfigFromEnv,
  startShippingFromEnv,
  startShippingServer,
} from "./server.ts";
import { getShipment, openShippingDb } from "./store.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");

describe("shipping server", () => {
  let dir: string;
  let service: RunningService;
  let http: HttpCaller;
  let nowMs: number;

  const parcel = { order_id: "ord_1", address: "1 Main St, Springfield" };

  async function ship(headers: Record<string, string> = {}): Promise<Json> {
    return (await (await http.post("/shipments", parcel, headers)).json()) as Json;
  }

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-shipping-"));
    nowMs = START;
    service = await startShippingServer({
      port: 0,
      dbPath: join(dir, "shipping.db"),
      clock: () => new Date(nowMs),
      keyTtlMs: 60_000,
      log: () => {},
    });
    http = httpCaller(service.url);
  });

  afterEach(async () => {
    await service.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("answers GET /health", async () => {
    assert.deepEqual(await (await http.get("/health")).json(), { ok: true, service: "shipping" });
  });

  it("creates a shipment and lists it by order", async () => {
    const response = await http.post("/shipments", parcel);
    assert.equal(response.status, 201);
    const created = (await response.json()) as Json;
    assert.match(String(created.id), /^shp_[A-Za-z0-9]{12}$/);
    assert.deepEqual(created, {
      id: created.id,
      order_id: "ord_1",
      address: "1 Main St, Springfield",
      status: "created",
      created_at: "2026-01-01T00:00:00.000Z",
      cancelled_at: null,
    });
    assert.deepEqual(await http.list("/shipments?order_id=ord_1"), [created]);
    assert.deepEqual(await http.list("/shipments?order_id=ord_2"), []);
    assert.equal((await http.get("/shipments?order_id=")).status, 400);
  });

  it("cancels a shipment once", async () => {
    const created = await ship();
    nowMs = START + 1000;
    const path = `/shipments/${String(created.id)}/cancel`;
    const response = await http.post(path);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      ...created,
      status: "cancelled",
      cancelled_at: "2026-01-01T00:00:01.000Z",
    });
    const again = await http.post(path, {});
    assert.equal(again.status, 409);
    assert.deepEqual(await again.json(), { error: "shipment_already_cancelled" });
    const missing = await http.post("/shipments/shp_missing/cancel");
    assert.equal(missing.status, 404);
    assert.deepEqual(await missing.json(), { error: "shipment_not_found" });
  });

  it("replays a shipment and a cancel sent again with the same key", async () => {
    const first = await http.post("/shipments", parcel, { "Idempotency-Key": "create-shipment:ord_1" });
    const second = await http.post("/shipments", parcel, { "Idempotency-Key": "create-shipment:ord_1" });
    assert.equal(second.headers.get("idempotent-replayed"), "true");
    const created = (await first.json()) as Json;
    assert.deepEqual(await second.json(), created);
    assert.equal((await http.list("/shipments")).length, 1);

    const path = `/shipments/${String(created.id)}/cancel`;
    await http.post(path, undefined, { "Idempotency-Key": "cancel:ord_1" });
    const replayed = await http.post(path, undefined, { "Idempotency-Key": "cancel:ord_1" });
    assert.equal(replayed.status, 200);
    assert.equal(replayed.headers.get("idempotent-replayed"), "true");

    const reused = await http.post("/shipments", { ...parcel, address: "elsewhere" }, {
      "Idempotency-Key": "create-shipment:ord_1",
    });
    assert.equal(reused.status, 400);
    assert.deepEqual(await reused.json(), { error: "idempotency_key_reused" });
  });

  it("answers 503 on every non-admin endpoint while down", async () => {
    await http.post("/admin/outage", { down: true });
    for (const response of [
      await http.post("/shipments", parcel),
      await http.post("/shipments/shp_x/cancel"),
      await http.get("/shipments"),
    ]) {
      assert.equal(response.status, 503);
    }
    await http.post("/admin/outage", { down: false });
    assert.deepEqual(await http.list("/shipments"), []);
  });

  it("commits a held shipment, then replies only once released", async () => {
    const pending = http.post("/shipments", parcel, { "X-Hold-Reply": "after-shipment-before-ack" });
    await waitFor(async () => (await http.heldTokens()).includes("after-shipment-before-ack"));
    const committed = await http.list("/shipments?order_id=ord_1");
    assert.equal(committed.length, 1);
    await http.post("/admin/release", { token: "after-shipment-before-ack" });
    const response = await pending;
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), committed[0]);
  });

  it("refuses malformed shipments", async () => {
    for (const body of [{}, { order_id: "o" }, { ...parcel, address: "" }, { ...parcel, x: 1 }, null]) {
      const response = await http.post("/shipments", body);
      assert.equal(response.status, 400, JSON.stringify(body));
    }
    assert.equal((await http.post("/shipments/shp_x/cancel", { reason: "x" })).status, 400);
    assert.deepEqual(await http.list("/shipments"), []);
  });
});

describe("shipping settings and store", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-shipping-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("reads its settings from the environment", () => {
    assert.deepEqual(shippingConfigFromEnv({}), {
      port: DEFAULT_PORT,
      dbPath: DEFAULT_DB_PATH,
      keyTtlMs: DEFAULT_KEY_TTL_MS,
    });
    assert.equal(shippingConfigFromEnv({ SHIPPING_DB: "/s.db" }).dbPath, "/s.db");
  });

  it("starts from the environment and keeps shipments across a restart", async () => {
    const dbPath = join(dir, "nested", "shipping.db");
    const logs: LogEntry[] = [];
    const service = await startShippingFromEnv({ PORT: "0", SHIPPING_DB: dbPath }, (entry) =>
      logs.push(entry),
    );
    const created = await httpCaller(service.url).post("/shipments", { order_id: "o", address: "a" });
    const id = String(((await created.json()) as Json).id);
    await service.close();
    assert.ok(existsSync(dbPath));
    assert.deepEqual(logs, [{ service: "shipping", event: "listening", url: service.url, db: dbPath }]);

    const db = openShippingDb(dbPath);
    try {
      assert.equal(getShipment(db, id)?.status, "created");
      db.exec("PRAGMA ignore_check_constraints = ON");
      db.prepare("UPDATE shipments SET status = 'lost' WHERE id = ?").run(id);
      assert.throws(() => getShipment(db, id), /unknown status lost/);
    } finally {
      db.close();
    }
  });
});
