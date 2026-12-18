import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  canonicalJson,
  DEFAULT_DB_PATH,
  DEFAULT_KEY_TTL_MS,
  DEFAULT_PORT,
  DEFAULT_SEARCH_LAG_MS,
  paymentsConfigFromEnv,
  startPaymentsFromEnv,
  startPaymentsServer,
  type LogEntry,
  type PaymentsServer,
} from "./server.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const TTL = DEFAULT_KEY_TTL_MS;
const LAG = DEFAULT_SEARCH_LAG_MS;

type Json = Record<string, unknown>;

/** Poll `check` until it holds, failing after `timeoutMs`. */
async function waitFor(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error("timed out waiting for condition");
    }
    await delay(10);
  }
}

describe("payments server", () => {
  let dir: string;
  let server: PaymentsServer;
  let nowMs: number;
  let clockBroken: boolean;
  let logs: LogEntry[];

  function post(path: string, body: unknown, headers: Record<string, string> = {}) {
    return fetch(`${server.url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  function get(path: string, headers: Record<string, string> = {}) {
    return fetch(`${server.url}${path}`, { headers });
  }

  async function chargesFrom(path: string): Promise<Json[]> {
    const response = await get(path);
    assert.equal(response.status, 200);
    return ((await response.json()) as { data: Json[] }).data;
  }

  async function heldTokens(): Promise<string[]> {
    return ((await (await get("/admin/held")).json()) as { tokens: string[] }).tokens;
  }

  const charge = { amount_cents: 4999, customer: "cus_ada", metadata: { order_id: "ord_1" } };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-payments-"));
    nowMs = START;
    clockBroken = false;
    logs = [];
    server = await startPaymentsServer({
      port: 0,
      dbPath: join(dir, "payments.db"),
      keyTtlMs: TTL,
      searchLagMs: LAG,
      clock: () => {
        if (clockBroken) {
          throw new Error("clock broke");
        }
        return new Date(nowMs);
      },
      log: (entry) => logs.push(entry),
    });
  });

  afterEach(async () => {
    await server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("answers GET /health", async () => {
    const response = await get("/health");
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, service: "payments" });
  });

  describe("POST /charges", () => {
    it("creates a new charge on every call without a key", async () => {
      const first = await post("/charges", charge);
      const second = await post("/charges", charge);
      assert.equal(first.status, 201);
      assert.equal(second.status, 201);
      const a = (await first.json()) as Json;
      const b = (await second.json()) as Json;
      assert.match(String(a.id), /^ch_[A-Za-z0-9]{12}$/);
      assert.notEqual(a.id, b.id);
      assert.deepEqual(a, {
        id: a.id,
        amount_cents: 4999,
        customer: "cus_ada",
        metadata: { order_id: "ord_1" },
        status: "succeeded",
        created_at: "2026-01-01T00:00:00.000Z",
      });
      assert.equal(first.headers.get("idempotent-replayed"), null);
      assert.equal((await chargesFrom("/charges?order_id=ord_1")).length, 2);
    });

    it("leaves metadata empty when the caller sent no order id", async () => {
      const response = await post("/charges", { amount_cents: 100, customer: "cus_bob" });
      assert.deepEqual(((await response.json()) as Json).metadata, {});
      const untagged = await post("/charges", {
        amount_cents: 100,
        customer: "cus_bob",
        metadata: {},
      });
      assert.deepEqual(((await untagged.json()) as Json).metadata, {});
    });
  });

  describe("idempotency keys", () => {
    it("replays the first response exactly within the TTL", async () => {
      const first = await post("/charges", charge, { "Idempotency-Key": "key-1" });
      const firstText = await first.text();
      nowMs = START + TTL - 1;
      const reordered = { metadata: { order_id: "ord_1" }, customer: "cus_ada", amount_cents: 4999 };
      const second = await post("/charges", reordered, { "Idempotency-Key": "key-1" });

      assert.equal(first.status, 201);
      assert.equal(second.status, 201);
      assert.equal(second.headers.get("idempotent-replayed"), "true");
      assert.equal(await second.text(), firstText);
      assert.equal((await chargesFrom("/charges")).length, 1);
    });

    it("refuses a key reused with a different body", async () => {
      await post("/charges", charge, { "Idempotency-Key": "key-1" });
      const reused = await post("/charges", { ...charge, amount_cents: 5000 }, {
        "Idempotency-Key": "key-1",
      });
      assert.equal(reused.status, 400);
      assert.deepEqual(await reused.json(), { error: "idempotency_key_reused" });
      assert.equal((await chargesFrom("/charges")).length, 1);
    });

    it("treats a key older than the TTL as new, then replays the new charge", async () => {
      const first = (await (await post("/charges", charge, { "Idempotency-Key": "k" })).json()) as Json;
      nowMs = START + TTL;
      const retry = await post("/charges", charge, { "Idempotency-Key": "k" });
      const second = (await retry.json()) as Json;
      assert.equal(retry.status, 201);
      assert.equal(retry.headers.get("idempotent-replayed"), null);
      assert.notEqual(second.id, first.id);
      assert.equal((await chargesFrom("/charges?order_id=ord_1")).length, 2);

      nowMs = START + TTL + 1000;
      const again = await post("/charges", charge, { "Idempotency-Key": "k" });
      assert.equal(again.headers.get("idempotent-replayed"), "true");
      assert.equal(((await again.json()) as Json).id, second.id);
    });

    it("lets a different body through once the key has expired", async () => {
      await post("/charges", charge, { "Idempotency-Key": "k" });
      nowMs = START + TTL;
      const changed = await post("/charges", { ...charge, amount_cents: 1 }, { "Idempotency-Key": "k" });
      assert.equal(changed.status, 201);
    });

    it("refuses a key reused on another endpoint", async () => {
      const created = (await (await post("/charges", charge, { "Idempotency-Key": "k" })).json()) as Json;
      const refund = await post("/refunds", { charge_id: created.id }, { "Idempotency-Key": "k" });
      assert.equal(refund.status, 400);
      assert.deepEqual(await refund.json(), { error: "idempotency_key_reused" });
    });

    it("stores no key for a request refused by validation", async () => {
      const bad = await post("/charges", { ...charge, amount_cents: 0 }, { "Idempotency-Key": "k" });
      assert.equal(bad.status, 400);
      const good = await post("/charges", charge, { "Idempotency-Key": "k" });
      assert.equal(good.status, 201);
      assert.equal(good.headers.get("idempotent-replayed"), null);
    });

    it("refuses an overlong key", async () => {
      const response = await post("/charges", charge, { "Idempotency-Key": "k".repeat(256) });
      assert.equal(response.status, 400);
      assert.equal(((await response.json()) as Json).error, "invalid_request");
      assert.equal((await chargesFrom("/charges")).length, 0);
    });

    it("accepts a key of 255 characters", async () => {
      const response = await post("/charges", charge, { "Idempotency-Key": "k".repeat(255) });
      assert.equal(response.status, 201);
    });
  });

  describe("list and search", () => {
    it("lists a charge at once but finds it by search only after the lag", async () => {
      const created = (await (await post("/charges", charge)).json()) as Json;
      assert.deepEqual(await chargesFrom("/charges?order_id=ord_1"), [created]);
      assert.deepEqual(await chargesFrom("/charges/search?order_id=ord_1"), []);

      nowMs = START + LAG - 1;
      assert.deepEqual(await chargesFrom("/charges/search?order_id=ord_1"), []);

      nowMs = START + LAG;
      assert.deepEqual(await chargesFrom("/charges/search?order_id=ord_1"), [created]);
    });

    it("filters by order and by customer, oldest first", async () => {
      const a = (await (await post("/charges", charge)).json()) as Json;
      nowMs += 1;
      const b = (await (
        await post("/charges", { amount_cents: 10, customer: "cus_bob", metadata: { order_id: "ord_2" } })
      ).json()) as Json;
      nowMs += 1;
      const c = (await (await post("/charges", { amount_cents: 10, customer: "cus_ada" })).json()) as Json;

      assert.deepEqual(await chargesFrom("/charges"), [a, b, c]);
      assert.deepEqual(await chargesFrom("/charges?order_id=ord_2"), [b]);
      assert.deepEqual(await chargesFrom("/charges?customer=cus_ada"), [a, c]);
      assert.deepEqual(await chargesFrom("/charges?customer=cus_ada&order_id=ord_1"), [a]);
      assert.deepEqual(await chargesFrom("/charges?order_id=ord_missing"), []);

      nowMs = START + 2 + LAG;
      assert.deepEqual(await chargesFrom("/charges/search?customer=cus_ada"), [a, c]);
    });

    it("refuses an empty filter", async () => {
      for (const path of ["/charges?order_id=", "/charges/search?customer="]) {
        const response = await get(path);
        assert.equal(response.status, 400, path);
        assert.equal(((await response.json()) as Json).error, "invalid_request");
      }
    });
  });

  describe("outage mode", () => {
    it("answers 503 on every non-admin endpoint while down", async () => {
      const down = await post("/admin/outage", { down: true });
      assert.deepEqual(await down.json(), { down: true, search_lag_ms: LAG });

      const attempts = [
        post("/charges", charge),
        post("/refunds", { charge_id: "ch_000000000000" }),
        get("/charges"),
        get("/charges/search"),
        get("/health"),
        get("/nowhere"),
      ];
      for (const response of await Promise.all(attempts)) {
        assert.equal(response.status, 503);
        assert.deepEqual(await response.json(), { error: "service_unavailable" });
      }
      assert.deepEqual(await heldTokens(), []);

      await post("/admin/outage", { down: false });
      assert.equal((await get("/health")).status, 200);
      assert.deepEqual(await chargesFrom("/charges"), []);
    });

    it("changes the search lag and keeps it until told otherwise", async () => {
      const slow = await post("/admin/outage", { down: false, search_lag_ms: 10_000 });
      assert.deepEqual(await slow.json(), { down: false, search_lag_ms: 10_000 });
      await post("/charges", charge);

      nowMs = START + LAG;
      assert.deepEqual(await chargesFrom("/charges/search?order_id=ord_1"), []);
      nowMs = START + 10_000;
      assert.equal((await chargesFrom("/charges/search?order_id=ord_1")).length, 1);

      const toggled = await post("/admin/outage", { down: true });
      assert.deepEqual(await toggled.json(), { down: true, search_lag_ms: 10_000 });
    });

    it("refuses a malformed outage request", async () => {
      const bodies = [
        {},
        { down: "yes" },
        { down: true, search_lag_ms: -1 },
        { down: true, search_lag_ms: 1.5 },
        { down: true, extra: 1 },
        [true],
      ];
      for (const body of bodies) {
        const response = await post("/admin/outage", body);
        assert.equal(response.status, 400, JSON.stringify(body));
      }
      assert.equal((await post("/admin/outage", "{")).status, 400);
      assert.equal((await get("/health")).status, 200);
    });
  });

  describe("held replies", () => {
    it("commits a held charge, then replies only once released", async () => {
      let settled = false;
      const pending = post("/charges", charge, { "X-Hold-Reply": "t1" }).then((response) => {
        settled = true;
        return response;
      });
      await waitFor(async () => (await heldTokens()).includes("t1"));

      const committed = await chargesFrom("/charges?order_id=ord_1");
      assert.equal(committed.length, 1);
      assert.equal(settled, false);

      const release = await post("/admin/release", { token: "t1" });
      assert.deepEqual(await release.json(), { released: true });
      const response = await pending;
      assert.equal(response.status, 201);
      assert.deepEqual(await response.json(), committed[0]);
      assert.deepEqual(await heldTokens(), []);
    });

    it("drops a held reply when the caller hangs up", async () => {
      const controller = new AbortController();
      const pending = fetch(`${server.url}/charges`, {
        method: "POST",
        headers: { "content-type": "application/json", "X-Hold-Reply": "t2" },
        body: JSON.stringify(charge),
        signal: controller.signal,
      });
      await waitFor(async () => (await heldTokens()).includes("t2"));

      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
      await waitFor(async () => (await heldTokens()).length === 0);

      const release = await post("/admin/release", { token: "t2" });
      assert.deepEqual(await release.json(), { released: false });
      assert.equal((await chargesFrom("/charges")).length, 1);
    });

    it("releases every reply held under one token", async () => {
      const first = post("/charges", charge, { "X-Hold-Reply": "t3" });
      const second = post("/charges", charge, { "X-Hold-Reply": "t3" });
      await waitFor(async () => (await chargesFrom("/charges")).length === 2);
      await post("/admin/release", { token: "t3" });
      assert.deepEqual(
        (await Promise.all([first, second])).map((response) => response.status),
        [201, 201],
      );
    });

    it("holds refunds too, and never holds reads", async () => {
      const created = (await (await post("/charges", charge)).json()) as Json;
      const pending = post("/refunds", { charge_id: created.id }, { "X-Hold-Reply": "t4" });
      await waitFor(async () => (await heldTokens()).includes("t4"));
      assert.equal((await chargesFrom("/charges"))[0]?.status, "refunded");

      const read = await get("/charges", { "X-Hold-Reply": "t5" });
      assert.equal(read.status, 200);

      await post("/admin/release", { token: "t4" });
      assert.equal((await pending).status, 200);
    });

    it("drops held replies when the server closes", async () => {
      const pending = post("/charges", charge, { "X-Hold-Reply": "t6" });
      await waitFor(async () => (await heldTokens()).includes("t6"));
      await server.close();
      await assert.rejects(pending);
    });

    it("refuses a malformed release request", async () => {
      for (const body of [{}, { token: "" }, { token: 1 }, { token: "t", more: 1 }, "null"]) {
        const response = await post("/admin/release", body);
        assert.equal(response.status, 400, JSON.stringify(body));
      }
    });
  });

  describe("POST /refunds", () => {
    it("marks the charge refunded", async () => {
      const created = (await (await post("/charges", charge)).json()) as Json;
      const response = await post("/refunds", { charge_id: created.id });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ...created, status: "refunded" });
      assert.equal((await chargesFrom("/charges"))[0]?.status, "refunded");
    });

    it("replays a refund sent again with the same key", async () => {
      const created = (await (await post("/charges", charge)).json()) as Json;
      const first = await post("/refunds", { charge_id: created.id }, { "Idempotency-Key": "r" });
      const second = await post("/refunds", { charge_id: created.id }, { "Idempotency-Key": "r" });
      assert.equal(second.status, 200);
      assert.equal(second.headers.get("idempotent-replayed"), "true");
      assert.deepEqual(await second.json(), await first.json());
    });

    it("refuses to refund the same charge twice without a key", async () => {
      const created = (await (await post("/charges", charge)).json()) as Json;
      await post("/refunds", { charge_id: created.id });
      const again = await post("/refunds", { charge_id: created.id });
      assert.equal(again.status, 400);
      assert.deepEqual(await again.json(), { error: "charge_already_refunded" });
    });

    it("answers 404 for an unknown charge, and replays that answer", async () => {
      const missing = { charge_id: "ch_doesnotexist" };
      const first = await post("/refunds", missing, { "Idempotency-Key": "r404" });
      assert.equal(first.status, 404);
      assert.deepEqual(await first.json(), { error: "charge_not_found" });
      const second = await post("/refunds", missing, { "Idempotency-Key": "r404" });
      assert.equal(second.status, 404);
      assert.equal(second.headers.get("idempotent-replayed"), "true");
    });
  });

  describe("request validation", () => {
    const badCharges: [string, unknown][] = [
      ["an array body", [charge]],
      ["a null body", null],
      ["a missing amount", { customer: "cus_ada" }],
      ["a zero amount", { ...charge, amount_cents: 0 }],
      ["a negative amount", { ...charge, amount_cents: -5 }],
      ["a fractional amount", { ...charge, amount_cents: 1.5 }],
      ["a string amount", { ...charge, amount_cents: "4999" }],
      ["a missing customer", { amount_cents: 100 }],
      ["an empty customer", { ...charge, customer: "" }],
      ["an unknown parameter", { ...charge, currency: "usd" }],
      ["null metadata", { ...charge, metadata: null }],
      ["an unsupported metadata key", { ...charge, metadata: { order_id: "o", note: "x" } }],
      ["an empty order id", { ...charge, metadata: { order_id: "" } }],
      ["a numeric order id", { ...charge, metadata: { order_id: 7 } }],
    ];

    for (const [name, body] of badCharges) {
      it(`refuses a charge with ${name}`, async () => {
        const response = await post("/charges", body);
        assert.equal(response.status, 400);
        const reply = (await response.json()) as Json;
        assert.equal(reply.error, "invalid_request");
        assert.equal(typeof reply.message, "string");
        assert.equal((await chargesFrom("/charges")).length, 0);
      });
    }

    it("refuses a refund without a charge id or with extra parameters", async () => {
      for (const body of [{}, { charge_id: 5 }, { charge_id: "ch_x", amount: 1 }]) {
        const response = await post("/refunds", body);
        assert.equal(response.status, 400, JSON.stringify(body));
        assert.equal(((await response.json()) as Json).error, "invalid_request");
      }
    });

    it("refuses a body that is not JSON", async () => {
      for (const body of ["{not json", ""]) {
        const response = await post("/charges", body);
        assert.equal(response.status, 400);
        assert.deepEqual(await response.json(), { error: "invalid_json" });
      }
    });

    it("refuses a body over one megabyte", async () => {
      const huge = JSON.stringify({ ...charge, customer: "x".repeat(1024 * 1024) });
      const response = await post("/charges", huge);
      assert.equal(response.status, 413);
      assert.deepEqual(await response.json(), { error: "body_too_large" });
    });

    it("answers 404 for an unknown route or method", async () => {
      for (const response of [await get("/nowhere"), await get("/refunds"), await post("/health", {})]) {
        assert.equal(response.status, 404);
        assert.deepEqual(await response.json(), { error: "not_found" });
      }
    });
  });

  it("answers 500 and logs one JSON entry when a request fails", async () => {
    clockBroken = true;
    const response = await get("/charges/search?order_id=ord_1");
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "internal_error" });
    assert.deepEqual(logs, [
      {
        service: "payments",
        event: "request_failed",
        method: "GET",
        path: "/charges/search?order_id=ord_1",
        error: "clock broke",
      },
    ]);
  });

  it("stores no key for a write that fails, so a retry creates the charge", async () => {
    clockBroken = true;
    const response = await post("/charges", charge, { "Idempotency-Key": "k" });
    assert.equal(response.status, 500);
    clockBroken = false;
    assert.equal((await post("/charges", charge, { "Idempotency-Key": "k" })).status, 201);
    assert.equal((await chargesFrom("/charges")).length, 1);
  });
});

describe("payments server lifecycle", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-payments-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("keeps charges across a restart", async () => {
    const dbPath = join(dir, "payments.db");
    const first = await startPaymentsServer({ port: 0, dbPath, log: () => {} });
    await fetch(`${first.url}/charges`, {
      method: "POST",
      body: JSON.stringify({ amount_cents: 1, customer: "c" }),
    });
    await first.close();
    await first.close();

    const second = await startPaymentsServer({ port: 0, dbPath, log: () => {} });
    const listed = (await (await fetch(`${second.url}/charges`)).json()) as { data: Json[] };
    assert.equal(listed.data.length, 1);
    await second.close();
  });

  it("refuses a negative TTL or search lag", async () => {
    const dbPath = join(dir, "payments.db");
    await assert.rejects(startPaymentsServer({ port: 0, dbPath, keyTtlMs: -1 }), RangeError);
    await assert.rejects(startPaymentsServer({ port: 0, dbPath, searchLagMs: 0.5 }), RangeError);
  });

  it("fails to start on a port already in use", async () => {
    const first = await startPaymentsServer({ port: 0, dbPath: join(dir, "a.db") });
    const port = Number(new URL(first.url).port);
    await assert.rejects(
      startPaymentsServer({ port, dbPath: join(dir, "b.db") }),
      /EADDRINUSE/,
    );
    await first.close();
  });
});

describe("canonicalJson", () => {
  it("sorts object keys at every depth and keeps array order", () => {
    assert.equal(
      canonicalJson({ b: 1, a: { d: [2, { z: null, y: "s" }], c: true } }),
      '{"a":{"c":true,"d":[2,{"y":"s","z":null}]},"b":1}',
    );
  });
});

describe("paymentsConfigFromEnv", () => {
  it("uses safe local defaults", () => {
    assert.deepEqual(paymentsConfigFromEnv({}), {
      port: DEFAULT_PORT,
      dbPath: DEFAULT_DB_PATH,
      keyTtlMs: DEFAULT_KEY_TTL_MS,
      searchLagMs: DEFAULT_SEARCH_LAG_MS,
    });
    assert.deepEqual(paymentsConfigFromEnv({ PORT: " ", PAYMENTS_DB: "" }).dbPath, DEFAULT_DB_PATH);
  });

  it("reads every setting from the environment", () => {
    const env = {
      PORT: "4200",
      PAYMENTS_DB: "/data/payments.db",
      PAYMENTS_KEY_TTL_MS: "60000",
      PAYMENTS_SEARCH_LAG_MS: "0",
    };
    assert.deepEqual(paymentsConfigFromEnv(env), {
      port: 4200,
      dbPath: "/data/payments.db",
      keyTtlMs: 60_000,
      searchLagMs: 0,
    });
  });

  it("refuses a setting that is not a non-negative integer", () => {
    assert.throws(() => paymentsConfigFromEnv({ PAYMENTS_KEY_TTL_MS: "a day" }), /PAYMENTS_KEY_TTL_MS/);
    assert.throws(() => paymentsConfigFromEnv({ PAYMENTS_SEARCH_LAG_MS: "-1" }), RangeError);
    assert.throws(() => paymentsConfigFromEnv({ PORT: "80.5" }), /PORT/);
  });
});

describe("startPaymentsFromEnv", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-payments-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("creates the database folder and logs where it listens", async () => {
    const dbPath = join(dir, "nested", "payments.db");
    const logs: LogEntry[] = [];
    const server = await startPaymentsFromEnv({ PORT: "0", PAYMENTS_DB: dbPath }, (entry) =>
      logs.push(entry),
    );
    try {
      assert.ok(existsSync(dbPath));
      assert.deepEqual(logs, [
        { service: "payments", event: "listening", url: server.url, db: dbPath },
      ]);
      assert.equal((await fetch(`${server.url}/health`)).status, 200);
    } finally {
      await server.close();
    }
  });

  it("runs as `node services/payments/server.ts`", async () => {
    const script = fileURLToPath(new URL("./server.ts", import.meta.url));
    const env: Record<string, string | undefined> = {
      ...process.env,
      PORT: "0",
      PAYMENTS_DB: join(dir, "payments.db"),
    };
    delete env.NODE_TEST_CONTEXT;
    const child = spawn(process.execPath, [script], { env, stdio: ["ignore", "pipe", "inherit"] });
    const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
    try {
      const line = await new Promise<string>((resolveLine, rejectLine) => {
        let buffered = "";
        child.stdout.on("data", (chunk: Buffer) => {
          buffered += chunk.toString("utf8");
          const end = buffered.indexOf("\n");
          if (end >= 0) {
            resolveLine(buffered.slice(0, end));
          }
        });
        child.once("exit", (code) => rejectLine(new Error(`server exited early with ${code}`)));
      });
      const entry = JSON.parse(line) as Json;
      assert.equal(entry.event, "listening");
      assert.equal(typeof entry.at, "string");
      const health = await fetch(`${String(entry.url)}/health`);
      assert.equal(health.status, 200);
    } finally {
      child.kill();
      await exited;
    }
  });
});
