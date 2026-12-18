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
  mailConfigFromEnv,
  startMailFromEnv,
  startMailServer,
} from "./server.ts";
import { listMessages, openMailDb } from "./store.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");

describe("mail server", () => {
  let dir: string;
  let service: RunningService;
  let http: HttpCaller;

  const email = {
    to: "ada@example.com",
    order_id: "ord_1",
    subject: "Your order is on its way",
    body: "Thanks for shopping with us.",
  };

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-mail-"));
    service = await startMailServer({
      port: 0,
      dbPath: join(dir, "mail.db"),
      clock: () => new Date(START),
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
    assert.deepEqual(await (await http.get("/health")).json(), { ok: true, service: "mail" });
  });

  it("appends every message to the outbox and lists it by order", async () => {
    const response = await http.post("/messages", email);
    assert.equal(response.status, 201);
    const sent = (await response.json()) as Json;
    assert.match(String(sent.id), /^msg_[A-Za-z0-9]{12}$/);
    assert.deepEqual(sent, { id: sent.id, ...email, sent_at: "2026-01-01T00:00:00.000Z" });
    await http.post("/messages", { ...email, order_id: "ord_2" });
    await http.post("/messages", email);
    assert.equal((await http.list("/messages?order_id=ord_1")).length, 2);
    assert.equal((await http.list("/messages")).length, 3);
    assert.equal((await http.get("/messages?order_id=")).status, 400);
  });

  it("replays a message sent again with the same key, so it goes out once", async () => {
    const first = await http.post("/messages", email, { "Idempotency-Key": "send-email:ord_1" });
    const second = await http.post("/messages", email, { "Idempotency-Key": "send-email:ord_1" });
    assert.equal(second.status, 201);
    assert.equal(second.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(await second.json(), await first.json());
    assert.equal((await http.list("/messages?order_id=ord_1")).length, 1);
    const reused = await http.post("/messages", { ...email, subject: "x" }, {
      "Idempotency-Key": "send-email:ord_1",
    });
    assert.equal(reused.status, 400);
  });

  it("has no way to delete or recall a message", async () => {
    const sent = (await (await http.post("/messages", email)).json()) as Json;
    const attempts = [
      await fetch(`${service.url}/messages/${String(sent.id)}`, { method: "DELETE" }),
      await fetch(`${service.url}/messages`, { method: "DELETE" }),
      await http.post(`/messages/${String(sent.id)}/cancel`),
      await http.get(`/messages/${String(sent.id)}`),
    ];
    for (const response of attempts) {
      assert.equal(response.status, 404);
    }
    assert.equal((await http.list("/messages")).length, 1);
  });

  it("answers 503 on every non-admin endpoint while down", async () => {
    await http.post("/admin/outage", { down: true });
    assert.equal((await http.post("/messages", email)).status, 503);
    assert.equal((await http.get("/messages")).status, 503);
    await http.post("/admin/outage", { down: false });
    assert.deepEqual(await http.list("/messages"), []);
  });

  it("commits a held message, then replies only once released", async () => {
    const pending = http.post("/messages", email, { "X-Hold-Reply": "after-email" });
    await waitFor(async () => (await http.heldTokens()).includes("after-email"));
    const committed = await http.list("/messages?order_id=ord_1");
    assert.equal(committed.length, 1);
    await http.post("/admin/release", { token: "after-email" });
    const response = await pending;
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), committed[0]);
  });

  it("refuses malformed messages", async () => {
    const bodies = [{}, { ...email, to: "nobody" }, { ...email, body: "" }, { ...email, cc: "x@y" }, [email]];
    for (const body of bodies) {
      const response = await http.post("/messages", body);
      assert.equal(response.status, 400, JSON.stringify(body));
      assert.equal(((await response.json()) as Json).error, "invalid_request");
    }
    assert.deepEqual(await http.list("/messages"), []);
  });
});

describe("mail settings", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-mail-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("reads its settings from the environment", () => {
    assert.deepEqual(mailConfigFromEnv({}), {
      port: DEFAULT_PORT,
      dbPath: DEFAULT_DB_PATH,
      keyTtlMs: DEFAULT_KEY_TTL_MS,
    });
    assert.equal(mailConfigFromEnv({ MAIL_KEY_TTL_MS: "5" }).keyTtlMs, 5);
  });

  it("starts from the environment and keeps the outbox across a restart", async () => {
    const dbPath = join(dir, "nested", "mail.db");
    const logs: LogEntry[] = [];
    const service = await startMailFromEnv({ PORT: "0", MAIL_DB: dbPath }, (entry) => logs.push(entry));
    await httpCaller(service.url).post("/messages", { to: "a@b", order_id: "o", subject: "s", body: "b" });
    await service.close();
    assert.ok(existsSync(dbPath));
    assert.deepEqual(logs, [{ service: "mail", event: "listening", url: service.url, db: dbPath }]);
    const db = openMailDb(dbPath);
    try {
      assert.equal(listMessages(db, "o").length, 1);
      assert.equal(listMessages(db).length, 1);
    } finally {
      db.close();
    }
  });
});
