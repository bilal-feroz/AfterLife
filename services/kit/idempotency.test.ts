import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import type { DatabaseSync } from "node:sqlite";
import { openServiceDb } from "./db.ts";
import { errorReply, ok, reply, startService, type RunningService } from "./http.ts";
import {
  canonicalJson,
  findIdempotencyKey,
  IDEMPOTENCY_SCHEMA,
  idempotentAction,
  idempotentEndpoint,
  parsePathId,
  readIdempotencyKey,
  requestHash,
  runIdempotent,
  saveIdempotencyKey,
  type IdempotencyContext,
} from "./idempotency.ts";
import { httpCaller, type HttpCaller, type Json } from "./testing.ts";

const START = Date.parse("2026-01-01T00:00:00.000Z");
const TTL = 60_000;

function requestWithKey(key?: string): IncomingMessage {
  const headers = key === undefined ? {} : { "idempotency-key": key };
  return { headers } as unknown as IncomingMessage;
}

describe("canonicalJson and requestHash", () => {
  it("sorts object keys at every depth and keeps array order", () => {
    assert.equal(
      canonicalJson({ b: 1, a: { d: [2, { z: null, y: "s" }], c: true } }),
      '{"a":{"c":true,"d":[2,{"y":"s","z":null}]},"b":1}',
    );
  });

  it("gives equal requests one hash, whatever their key order", () => {
    const a = requestHash("POST /x", { a: 1, b: 2 });
    assert.equal(requestHash("POST /x", { b: 2, a: 1 }), a);
    assert.notEqual(requestHash("POST /y", { a: 1, b: 2 }), a);
    assert.notEqual(requestHash("POST /x", { a: 1, b: 3 }), a);
    assert.match(a, /^[0-9a-f]{64}$/);
  });
});

describe("readIdempotencyKey", () => {
  it("accepts no key, or a key of 1 to 255 characters", () => {
    assert.deepEqual(readIdempotencyKey(requestWithKey()), ok(undefined));
    assert.deepEqual(readIdempotencyKey(requestWithKey("k")), ok("k"));
    assert.deepEqual(readIdempotencyKey(requestWithKey("k".repeat(255))), ok("k".repeat(255)));
    assert.equal(readIdempotencyKey(requestWithKey("")).ok, false);
    assert.equal(readIdempotencyKey(requestWithKey("k".repeat(256))).ok, false);
  });
});

describe("parsePathId", () => {
  it("takes the id from the path and refuses any parameter", () => {
    assert.deepEqual(parsePathId({}, { id: "x" }), ok("x"));
    assert.equal(parsePathId({ reason: "late" }, { id: "x" }).ok, false);
    assert.equal(parsePathId(null, { id: "x" }).ok, false);
  });
});

describe("idempotency store and runIdempotent", () => {
  let db: DatabaseSync;
  let nowMs: number;
  let ctx: IdempotencyContext;
  let runs: number;

  const execute = (): ReturnType<typeof reply> => reply(201, { run: ++runs });

  beforeEach(() => {
    db = openServiceDb(":memory:", IDEMPOTENCY_SCHEMA);
    nowMs = START;
    runs = 0;
    ctx = { db, clock: () => new Date(nowMs), keyTtlMs: TTL };
  });

  afterEach(() => {
    db.close();
  });

  it("saves, finds and overwrites a key's record", () => {
    const record = {
      key: "k",
      requestHash: "h1",
      response: { status: 201, body: { id: "x" } },
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    assert.equal(findIdempotencyKey(db, "k"), undefined);
    saveIdempotencyKey(db, record);
    assert.deepEqual(findIdempotencyKey(db, "k"), record);
    const renewed = { ...record, requestHash: "h2", createdAt: "2026-01-02T00:00:00.000Z" };
    saveIdempotencyKey(db, renewed);
    assert.deepEqual(findIdempotencyKey(db, "k"), renewed);
  });

  it("runs every time without a key", () => {
    runIdempotent(ctx, undefined, "h", execute);
    runIdempotent(ctx, undefined, "h", execute);
    assert.equal(runs, 2);
    assert.equal(findIdempotencyKey(db, "h"), undefined);
  });

  it("replays the first response within the TTL", () => {
    const first = runIdempotent(ctx, "k", "h", execute);
    nowMs = START + TTL - 1;
    const second = runIdempotent(ctx, "k", "h", execute);
    assert.deepEqual(first, { status: 201, body: { run: 1 } });
    assert.deepEqual(second, {
      status: 201,
      body: { run: 1 },
      headers: { "Idempotent-Replayed": "true" },
    });
    assert.equal(runs, 1);
  });

  it("refuses a fresh key reused for a different request", () => {
    runIdempotent(ctx, "k", "h", execute);
    assert.deepEqual(
      runIdempotent(ctx, "k", "other", execute),
      errorReply(400, "idempotency_key_reused"),
    );
    assert.equal(runs, 1);
  });

  it("treats an expired key as new and starts its TTL again", () => {
    runIdempotent(ctx, "k", "h", execute);
    nowMs = START + TTL;
    assert.deepEqual(runIdempotent(ctx, "k", "other", execute).body, { run: 2 });
    assert.equal(findIdempotencyKey(db, "k")?.createdAt, new Date(START + TTL).toISOString());
  });

  it("stores no key when the work throws", () => {
    assert.throws(
      () =>
        runIdempotent(ctx, "k", "h", () => {
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(findIdempotencyKey(db, "k"), undefined);
  });
});

describe("idempotent endpoints over HTTP", () => {
  let db: DatabaseSync;
  let service: RunningService;
  let http: HttpCaller;
  let made: string[];

  beforeEach(async () => {
    db = openServiceDb(":memory:", IDEMPOTENCY_SCHEMA);
    made = [];
    service = await startService<IdempotencyContext>({
      name: "toy",
      port: 0,
      ctx: { db, clock: () => new Date(START), keyTtlMs: TTL },
      routes: [
        {
          method: "POST",
          path: "/things",
          handler: idempotentEndpoint(
            (body) => ok(body),
            (_ctx, input) => {
              made.push(JSON.stringify(input));
              return reply(201, { made: made.length });
            },
          ),
        },
        {
          method: "POST",
          path: "/things/:id/close",
          handler: idempotentAction((_ctx, id) => reply(200, { closed: id })),
        },
      ],
      log: () => {},
      onClose: () => db.close(),
    });
    http = httpCaller(service.url);
  });

  afterEach(async () => {
    await service.close();
  });

  it("replays under a key and refuses the key on another path", async () => {
    const first = await http.post("/things", { a: 1 }, { "Idempotency-Key": "k" });
    const second = await http.post("/things", { a: 1 }, { "Idempotency-Key": "k" });
    assert.equal(second.headers.get("idempotent-replayed"), "true");
    assert.deepEqual(await second.json(), await first.json());
    const elsewhere = await http.post("/things/t1/close", {}, { "Idempotency-Key": "k" });
    assert.equal(elsewhere.status, 400);
    assert.deepEqual(await elsewhere.json(), { error: "idempotency_key_reused" });
    assert.equal(made.length, 1);
  });

  it("refuses broken JSON and a bad key before running anything", async () => {
    assert.equal((await http.post("/things", "{")).status, 400);
    assert.equal((await http.post("/things", "")).status, 400);
    const longKey = await http.post("/things", {}, { "Idempotency-Key": "k".repeat(256) });
    assert.equal(longKey.status, 400);
    assert.equal(((await longKey.json()) as Json).error, "invalid_request");
    assert.equal(made.length, 0);
  });

  it("runs an action on the path's id with an empty body or {}", async () => {
    const empty = await http.post("/things/t1/close");
    assert.deepEqual(await empty.json(), { closed: "t1" });
    const braces = await http.post("/things/t%202/close", {});
    assert.deepEqual(await braces.json(), { closed: "t 2" });
    const withParams = await http.post("/things/t1/close", { reason: "x" });
    assert.equal(withParams.status, 400);
  });

  it("replays an action under its key, even one sent first with an empty body", async () => {
    const first = await http.post("/things/t1/close", undefined, { "Idempotency-Key": "c" });
    const second = await http.post("/things/t1/close", {}, { "Idempotency-Key": "c" });
    assert.equal(first.status, 200);
    assert.equal(second.headers.get("idempotent-replayed"), "true");
  });
});
