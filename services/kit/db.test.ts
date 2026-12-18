import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { inTransaction, newId, openServiceDb, readStatus, sqlList, textOrNull } from "./db.ts";

const SCHEMA = "CREATE TABLE IF NOT EXISTS things (id TEXT PRIMARY KEY);";

describe("service db kit", () => {
  let dir: string;
  let dbPath: string;
  let db: DatabaseSync;

  const count = (): number =>
    Number((db.prepare("SELECT COUNT(*) AS n FROM things").get() as { n: number }).n);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-kit-db-"));
    dbPath = join(dir, "kit.db");
    db = openServiceDb(dbPath, SCHEMA);
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it("opens with WAL on and the schema in place, and reopens without losing data", () => {
    const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
    assert.equal(mode.journal_mode, "wal");
    db.prepare("INSERT INTO things (id) VALUES (?)").run("a");
    db.close();
    db = openServiceDb(dbPath, SCHEMA);
    assert.equal(count(), 1);
  });

  it("commits a transaction's work and returns its result", () => {
    const result = inTransaction(db, () => {
      db.prepare("INSERT INTO things (id) VALUES (?)").run("a");
      return "done";
    });
    assert.equal(result, "done");
    assert.equal(count(), 1);
  });

  it("rolls a transaction back when the work throws", () => {
    assert.throws(
      () =>
        inTransaction(db, () => {
          db.prepare("INSERT INTO things (id) VALUES (?)").run("a");
          throw new Error("boom");
        }),
      /boom/,
    );
    assert.equal(count(), 0);
    assert.equal(
      inTransaction(db, () => "next"),
      "next",
    );
  });
});

describe("newId", () => {
  it("is the prefix plus 12 letters or digits, and differs each time", () => {
    const ids = new Set(Array.from({ length: 50 }, () => newId("res")));
    assert.equal(ids.size, 50);
    for (const id of ids) {
      assert.match(id, /^res_[A-Za-z0-9]{12}$/);
    }
  });
});

describe("row helpers", () => {
  it("quotes a list for a CHECK constraint", () => {
    assert.equal(sqlList(["a", "b"]), "'a', 'b'");
  });

  it("reads a known status and refuses an unknown one", () => {
    const statuses = ["open", "shut"] as const;
    assert.equal(readStatus(statuses, { id: "x1", status: "shut" }, "thing"), "shut");
    assert.throws(
      () => readStatus(statuses, { id: "x1", status: "lost" }, "thing"),
      /thing x1 has unknown status lost/,
    );
  });

  it("reads nullable text", () => {
    assert.equal(textOrNull(null), null);
    assert.equal(textOrNull(undefined), null);
    assert.equal(textOrNull("t"), "t");
  });
});
