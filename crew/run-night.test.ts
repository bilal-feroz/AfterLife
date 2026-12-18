import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { shopEnv } from "../chaos/jobs.ts";
import { startShopFixture, type ShopFixture } from "../shop/testing.ts";
import { nightLogPaths } from "./log.ts";
import { nightPaths } from "./night.ts";
import { runNightScript, runSweepCycleFromEnv } from "./run-night.ts";

const NIGHT = "2026-12-18";

type LogLine = { role: string; event: string; message: string; error?: string; mode?: string };

function events(root: string): LogLine[] {
  return readFileSync(nightLogPaths(join(root, "runs")).json, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as LogLine);
}

describe("node crew/run-night.ts", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "afterlife-run-night-"));
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function finish(night: string): void {
    const paths = nightPaths(root, night);
    mkdirSync(paths.dir, { recursive: true });
    writeFileSync(paths.finished, JSON.stringify({ night, finishedAt: `${night}T03:00:00.000Z` }));
  }

  it("does not run a night that already finished, named or by default", async () => {
    finish(NIGHT);
    assert.deepEqual(await runNightScript(["--night", NIGHT], { root, env: {}, log: () => {} }), {
      night: NIGHT,
      status: "already-finished",
    });
    assert.deepEqual(await runNightScript([], { root, env: {}, log: () => {}, at: `${NIGHT}T23:00:00.000Z` }), {
      night: NIGHT,
      status: "already-finished",
    });
    assert.deepEqual(
      events(root).map((event) => [event.role, event.event, event.mode]),
      [
        ["night-shift", "night_already_finished", "keyless"],
        ["night-shift", "night_already_finished", "keyless"],
      ],
    );
    await runNightScript(["--night", NIGHT], { root, env: { AFTERLIFE_LIVE: "1" }, log: () => {} });
    assert.equal(events(root).at(-1)?.mode, "live");
  });

  it("refuses unknown arguments, a night that is not a date and a bad crash point", async () => {
    await assert.rejects(runNightScript(["--nite", NIGHT], { root, env: {} }));
    await assert.rejects(runNightScript(["--night", "18/12/2026"], { root, env: {} }), /night must be YYYY-MM-DD/);
    await assert.rejects(
      runNightScript(["--night", NIGHT], { root, env: { AFTERLIFE_NIGHT_CRASH_AT: "after-dinner" }, log: () => {} }),
      RangeError,
    );
    await assert.rejects(runNightScript(["--night", NIGHT], { root, env: { AFTERLIFE_LIVE: "perhaps" } }), RangeError);
    await assert.rejects(
      runNightScript(["--night", NIGHT], { root, env: { AFTERLIFE_TZ: "Mars/Olympus_Mons" }, log: () => {} }),
      /AFTERLIFE_TZ must be an IANA time zone/,
    );
  });
});

describe("the sweep-and-resurrect cycle", () => {
  let root: string;
  let fixture: ShopFixture;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "afterlife-sweep-cycle-"));
    fixture = await startShopFixture();
  });

  afterEach(async () => {
    await fixture.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("sweeps, resurrects and logs both to the night's log", async () => {
    const env = shopEnv({ services: fixture.urls, dbPath: fixture.dbPath });
    await runSweepCycleFromEnv(NIGHT, env, root, () => {});
    assert.deepEqual(
      events(root).map((event) => [event.role, event.event]),
      [
        ["coroner", "sweep_cycle_started"],
        ["coroner", "sweep_cycle_swept"],
        ["resurrector", "sweep_cycle_resurrected"],
      ],
    );
    assert.equal(events(root)[1].message, "swept the shop: no order is stuck");
  });

  it("logs a cycle that fails, and throws", async () => {
    // A folder where the shop database should be cannot be opened.
    const env = { ...shopEnv({ services: fixture.urls, dbPath: fixture.dbPath }), SHOP_DB: root };
    await assert.rejects(runSweepCycleFromEnv(NIGHT, env, root, () => {}));
    const failed = events(root).at(-1);
    assert.equal(failed?.event, "sweep_cycle_failed");
    assert.ok((failed?.error ?? "") !== "");
  });
});
