import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { openServiceDb } from "./db.ts";
import { reply, type LogEntry } from "./http.ts";
import { DEFAULT_KEY_TTL_MS, IDEMPOTENCY_SCHEMA } from "./idempotency.ts";
import {
  closeOnSignals,
  isMainModule,
  keyTtlOption,
  listByOrder,
  readInteger,
  readText,
  requireNonNegativeInteger,
  serviceConfigFromEnv,
  startDbService,
  startDbServiceFromEnv,
  startFromEnv,
  systemClock,
  type DbServiceSpec,
  type SignalHost,
} from "./service.ts";
import { httpCaller } from "./testing.ts";

const SCHEMA = `CREATE TABLE IF NOT EXISTS notes (order_id TEXT, text TEXT);${IDEMPOTENCY_SCHEMA}`;

const NOTES: DbServiceSpec = {
  name: "notes",
  envPrefix: "NOTES",
  defaultPort: 4999,
  defaultDbPath: ".afterlife/services/notes.db",
  routes: [
    {
      method: "GET",
      path: "/notes",
      handler: listByOrder((db, orderId) =>
        db
          .prepare("SELECT * FROM notes WHERE ($o IS NULL OR order_id = $o) ORDER BY rowid")
          .all({ $o: orderId ?? null }),
      ),
    },
    {
      method: "POST",
      path: "/notes",
      handler: ({ ctx }) => {
        ctx.db.prepare("INSERT INTO notes VALUES ('o1', ?)").run(String(ctx.keyTtlMs));
        return reply(201, { at: ctx.clock().toISOString() });
      },
    },
  ],
  openDb: (path) => openServiceDb(path, SCHEMA),
};

describe("environment settings", () => {
  it("reads non-negative integers, falling back when unset or blank", () => {
    assert.equal(readInteger({ N: "42" }, "N", 1), 42);
    assert.equal(readInteger({}, "N", 1), 1);
    assert.equal(readInteger({ N: "  " }, "N", 1), 1);
    assert.throws(() => readInteger({ N: "-1" }, "N", 1), /N must be a non-negative integer/);
    assert.throws(() => readInteger({ N: "1.5" }, "N", 1), RangeError);
    assert.throws(() => readInteger({ N: "abc" }, "N", 1), RangeError);
    assert.equal(requireNonNegativeInteger("x", 0), 0);
  });

  it("reads trimmed text, falling back when unset or blank", () => {
    assert.equal(readText({ T: " a.db " }, "T", "d"), "a.db");
    assert.equal(readText({ T: "" }, "T", "d"), "d");
    assert.equal(readText({}, "T", "d"), "d");
  });

  it("takes the key TTL from the option, else the environment, else 24 hours", () => {
    assert.equal(keyTtlOption("NOTES", 5, { NOTES_KEY_TTL_MS: "9" }), 5);
    assert.equal(keyTtlOption("NOTES", undefined, { NOTES_KEY_TTL_MS: "9" }), 9);
    assert.equal(keyTtlOption("NOTES", undefined, {}), DEFAULT_KEY_TTL_MS);
    assert.throws(() => keyTtlOption("NOTES", -1, {}), RangeError);
  });

  it("builds a service's settings from its prefix", () => {
    assert.deepEqual(serviceConfigFromEnv({}, NOTES), {
      port: 4999,
      dbPath: ".afterlife/services/notes.db",
      keyTtlMs: DEFAULT_KEY_TTL_MS,
    });
    assert.deepEqual(
      serviceConfigFromEnv({ PORT: "1", NOTES_DB: "/x.db", NOTES_KEY_TTL_MS: "2" }, NOTES),
      { port: 1, dbPath: "/x.db", keyTtlMs: 2 },
    );
  });

  it("gives the system time by default", () => {
    assert.ok(Math.abs(systemClock().getTime() - Date.now()) < 1000);
  });
});

describe("database-backed services", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-kit-service-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("starts with the context, lists by order and closes the database", async () => {
    const service = await startDbService(NOTES, {
      port: 0,
      dbPath: join(dir, "notes.db"),
      clock: () => new Date("2026-01-01T00:00:00.000Z"),
      keyTtlMs: 7,
      log: () => {},
    });
    const http = httpCaller(service.url);
    try {
      const created = await http.post("/notes", {});
      assert.deepEqual(await created.json(), { at: "2026-01-01T00:00:00.000Z" });
      assert.deepEqual(await http.list("/notes?order_id=o1"), [{ order_id: "o1", text: "7" }]);
      assert.deepEqual(await http.list("/notes?order_id=o2"), []);
      assert.equal((await http.list("/notes")).length, 1);
      assert.equal((await http.get("/notes?order_id=")).status, 400);
    } finally {
      await service.close();
    }
  });

  it("refuses a bad key TTL before opening anything", async () => {
    await assert.rejects(
      startDbService(NOTES, { port: 0, dbPath: join(dir, "notes.db"), keyTtlMs: -1 }),
      RangeError,
    );
    assert.equal(existsSync(join(dir, "notes.db")), false);
  });

  it("starts from the environment, creating the folder and logging where it listens", async () => {
    const dbPath = join(dir, "nested", "notes.db");
    const logs: LogEntry[] = [];
    const service = await startDbServiceFromEnv(NOTES, { PORT: "0", NOTES_DB: dbPath }, (entry) =>
      logs.push(entry),
    );
    try {
      assert.ok(existsSync(dbPath));
      assert.deepEqual(logs, [{ service: "notes", event: "listening", url: service.url, db: dbPath }]);
    } finally {
      await service.close();
    }
  });

  it("passes settings through startFromEnv", async () => {
    const dbPath = join(dir, "deep", "x.db");
    const logs: LogEntry[] = [];
    const fake = { url: "http://127.0.0.1:1", close: async () => {} };
    const started = await startFromEnv("x", { dbPath, extra: 1 }, async (config) => {
      assert.equal(config.extra, 1);
      return fake;
    }, (entry) => logs.push(entry));
    assert.equal(started, fake);
    assert.ok(existsSync(join(dir, "deep")));
    assert.equal(logs[0]?.event, "listening");
  });
});

describe("running as a script", () => {
  it("knows whether a module is the entry point", () => {
    const entry = join(tmpdir(), "script.ts");
    assert.equal(isMainModule(pathToFileURL(entry).href, entry), true);
    assert.equal(isMainModule(pathToFileURL(entry).href, join(tmpdir(), "other.ts")), false);
    assert.equal(isMainModule(pathToFileURL(entry).href, undefined), false);
  });

  function fakeHost(): SignalHost & { listeners: Map<string, () => void>; codes: number[] } {
    const listeners = new Map<string, () => void>();
    const codes: number[] = [];
    return {
      listeners,
      codes,
      once: (event, listener) => listeners.set(event, listener),
      exit: (code) => codes.push(code),
    };
  }

  it("closes on SIGINT or SIGTERM and exits 0", async () => {
    const host = fakeHost();
    let closed = 0;
    closeOnSignals({ close: async () => void closed++ }, host);
    assert.deepEqual([...host.listeners.keys()], ["SIGINT", "SIGTERM"]);
    host.listeners.get("SIGTERM")?.();
    await new Promise((resolveTick) => setImmediate(resolveTick));
    assert.equal(closed, 1);
    assert.deepEqual(host.codes, [0]);
  });

  it("exits 1 when closing fails", async () => {
    const host = fakeHost();
    closeOnSignals({ close: () => Promise.reject(new Error("stuck")) }, host);
    host.listeners.get("SIGINT")?.();
    await new Promise((resolveTick) => setImmediate(resolveTick));
    assert.deepEqual(host.codes, [1]);
  });
});
