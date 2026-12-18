import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { createPaymentsClient, PaymentsApiError, type PaymentsClient } from "./client.ts";
import { startPaymentsServer, type PaymentsServer } from "./server.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");

async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for condition");
    }
    await delay(10);
  }
}

function apiError(status: number, code: string) {
  return (error: unknown): boolean => {
    assert.ok(error instanceof PaymentsApiError);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    assert.equal(error.name, "PaymentsApiError");
    return true;
  };
}

describe("payments client", () => {
  let dir: string;
  let server: PaymentsServer;
  let client: PaymentsClient;
  let nowMs: number;

  const order = { amount_cents: 2500, customer: "cus_ada", metadata: { order_id: "ord_1" } };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-payments-client-"));
    nowMs = START;
    server = await startPaymentsServer({
      port: 0,
      dbPath: join(dir, "payments.db"),
      keyTtlMs: 60_000,
      searchLagMs: 2000,
      clock: () => new Date(nowMs),
      log: () => {},
    });
    client = createPaymentsClient(`${server.url}/`);
  });

  afterEach(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("drops trailing slashes from the base URL", () => {
    assert.equal(client.url, server.url);
  });

  it("checks health", async () => {
    assert.deepEqual(await client.health(), { ok: true, service: "payments" });
  });

  it("creates charges and reports replays", async () => {
    const plain = await client.createCharge(order);
    assert.equal(plain.replayed, false);
    assert.equal(plain.charge.status, "succeeded");
    assert.deepEqual(plain.charge.metadata, { order_id: "ord_1" });

    const first = await client.createCharge(order, { idempotencyKey: "ord_1:charge" });
    const second = await client.createCharge(order, { idempotencyKey: "ord_1:charge" });
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    assert.deepEqual(second.charge, first.charge);
  });

  it("throws PaymentsApiError with the service's code", async () => {
    await client.createCharge(order, { idempotencyKey: "k" });
    await assert.rejects(
      client.createCharge({ ...order, amount_cents: 1 }, { idempotencyKey: "k" }),
      apiError(400, "idempotency_key_reused"),
    );
    await assert.rejects(client.refund("ch_missing"), (error: unknown) => {
      assert.ok(error instanceof PaymentsApiError);
      assert.deepEqual(error.body, { error: "charge_not_found" });
      assert.match(error.message, /404 charge_not_found/);
      return true;
    });
  });

  it("lists at once and searches after the lag", async () => {
    const { charge } = await client.createCharge(order);
    const other = (await client.createCharge({ amount_cents: 1, customer: "cus_bob" })).charge;

    assert.deepEqual(await client.listCharges({ order_id: "ord_1" }), [charge]);
    assert.deepEqual(await client.listCharges({ customer: "cus_bob" }), [other]);
    assert.deepEqual(await client.listCharges(), [charge, other]);
    assert.deepEqual(await client.searchCharges({ order_id: "ord_1" }), []);

    nowMs = START + 2000;
    assert.deepEqual(await client.searchCharges({ order_id: "ord_1" }), [charge]);
    assert.deepEqual(await client.searchCharges(), [charge, other]);
  });

  it("refunds, with a replay under the same key", async () => {
    const { charge } = await client.createCharge(order);
    const first = await client.refund(charge.id, { idempotencyKey: "ord_1:refund" });
    const second = await client.refund(charge.id, { idempotencyKey: "ord_1:refund" });
    assert.equal(first.charge.status, "refunded");
    assert.equal(first.replayed, false);
    assert.equal(second.replayed, true);
    await assert.rejects(client.refund(charge.id), apiError(400, "charge_already_refunded"));
  });

  it("switches outage mode and search lag", async () => {
    assert.deepEqual(await client.setOutage({ down: true, search_lag_ms: 5000 }), {
      down: true,
      search_lag_ms: 5000,
    });
    await assert.rejects(client.health(), apiError(503, "service_unavailable"));
    await assert.rejects(client.listCharges(), apiError(503, "service_unavailable"));
    assert.deepEqual(await client.setOutage({ down: false }), { down: false, search_lag_ms: 5000 });
    assert.equal((await client.health()).ok, true);
  });

  it("holds a reply until released", async () => {
    const pending = client.createCharge(order, { holdReply: "hold-1" });
    await waitFor(async () => (await client.heldTokens()).includes("hold-1"));
    assert.equal((await client.listCharges({ order_id: "ord_1" })).length, 1);

    assert.equal(await client.release("hold-1"), true);
    assert.equal((await pending).charge.customer, "cus_ada");
    assert.equal(await client.release("hold-1"), false);
    assert.deepEqual(await client.heldTokens(), []);
  });

  it("gives up on a held reply when the signal aborts", async () => {
    const controller = new AbortController();
    const pending = client.createCharge(order, { holdReply: "hold-2", signal: controller.signal });
    await waitFor(async () => (await client.heldTokens()).includes("hold-2"));
    controller.abort();
    await assert.rejects(pending, { name: "AbortError" });
    await waitFor(async () => (await client.heldTokens()).length === 0);
  });
});

describe("payments client against a broken upstream", () => {
  let upstream: Server;
  let client: PaymentsClient;

  beforeEach(async () => {
    upstream = createServer((req, res) => {
      if (req.url === "/health") {
        res.writeHead(502, { "content-type": "text/plain" }).end("Bad gateway");
        return;
      }
      res.writeHead(500).end();
    });
    await new Promise<void>((resolveListen) => upstream.listen(0, "127.0.0.1", resolveListen));
    const { port } = upstream.address() as AddressInfo;
    client = createPaymentsClient(`http://127.0.0.1:${port}`);
  });

  afterEach(async () => {
    upstream.closeAllConnections();
    await new Promise((resolveClose) => upstream.close(resolveClose));
  });

  it("reports a non-JSON error body as text", async () => {
    await assert.rejects(client.health(), (error: unknown) => {
      assert.ok(error instanceof PaymentsApiError);
      assert.equal(error.code, "http_502");
      assert.equal(error.body, "Bad gateway");
      return true;
    });
  });

  it("reports an empty error body as undefined", async () => {
    await assert.rejects(client.heldTokens(), (error: unknown) => {
      assert.ok(error instanceof PaymentsApiError);
      assert.equal(error.code, "http_500");
      assert.equal(error.body, undefined);
      return true;
    });
  });
});
