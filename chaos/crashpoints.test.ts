import { describe, it, mock } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { waitFor } from "../services/kit/testing.ts";
import {
  CRASH_POINT_ENV,
  CRASH_POINTS,
  crashpoint,
  encodePlan,
  HOLD_EXPIRED_EXIT_CODE,
  HOLD_POINTS,
  holdReplyAt,
  holdToken,
  holdUntilKilled,
  isCrashPlan,
  isCrashPoint,
  isHoldPoint,
  MANUAL_JOB_ID,
  markerLine,
  parseCrashPlan,
  parseMarker,
  planHash,
  readCrashPlan,
  type CrashPlan,
} from "./crashpoints.ts";

const PLAN: CrashPlan = { jobId: "legacy", point: "after-charge", seed: 7 };

function envFor(plan: CrashPlan): Record<string, string> {
  return { [CRASH_POINT_ENV]: encodePlan(plan) };
}

describe("crash points", () => {
  it("are named in the order a job passes them", () => {
    assert.deepEqual(CRASH_POINTS, [
      "after-reserve",
      "after-charge-before-ack",
      "after-charge",
      "after-shipment-before-ack",
      "after-shipment",
      "after-email",
      "before-done",
    ]);
    assert.equal(isCrashPoint("after-email"), true);
    assert.equal(isCrashPoint("after-lunch"), false);
    assert.equal(isCrashPoint(3), false);
  });

  it("hold the reply at the two before-ack points, in the service that made the effect", () => {
    assert.deepEqual(HOLD_POINTS, {
      "after-charge-before-ack": "payments",
      "after-shipment-before-ack": "shipping",
    });
    assert.deepEqual(CRASH_POINTS.filter(isHoldPoint), Object.keys(HOLD_POINTS));
  });
});

describe("planHash", () => {
  it("is stable for equal plans, whatever their key order or extra fields", () => {
    const reordered = { seed: 7, point: "after-charge", jobId: "legacy" } as const;
    const extra = { ...PLAN, note: "ignored" } as CrashPlan;
    assert.equal(planHash(PLAN), planHash({ ...PLAN }));
    assert.equal(planHash(PLAN), planHash(reordered));
    assert.equal(planHash(PLAN), planHash(extra));
  });

  it("is the SHA-256 of the plan's canonical JSON", () => {
    const json = '{"jobId":"legacy","point":"after-charge","seed":7}';
    assert.equal(encodePlan(PLAN), json);
    assert.equal(planHash(PLAN), createHash("sha256").update(json).digest("hex"));
    assert.match(planHash(PLAN), /^[0-9a-f]{64}$/);
  });

  it("differs when any field differs", () => {
    const hashes = new Set([
      planHash(PLAN),
      planHash({ ...PLAN, jobId: "naive-omega" }),
      planHash({ ...PLAN, point: "after-email" }),
      planHash({ ...PLAN, seed: 8 }),
    ]);
    assert.equal(hashes.size, 4);
  });

  it("names the hold token", () => {
    assert.equal(holdToken(PLAN), `crash-${planHash(PLAN)}`);
  });
});

describe("reading a plan", () => {
  it("accepts a plan's JSON", () => {
    assert.deepEqual(parseCrashPlan(` ${encodePlan(PLAN)} `), PLAN);
    assert.deepEqual(readCrashPlan(envFor(PLAN)), PLAN);
  });

  it("accepts a bare point name as a manual plan", () => {
    assert.deepEqual(readCrashPlan({ [CRASH_POINT_ENV]: "before-done" }), {
      jobId: MANUAL_JOB_ID,
      point: "before-done",
      seed: 0,
    });
  });

  it("finds no plan when the variable is unset or blank", () => {
    assert.equal(readCrashPlan({}), undefined);
    assert.equal(readCrashPlan({ [CRASH_POINT_ENV]: "  " }), undefined);
  });

  it("refuses anything else", () => {
    for (const text of [
      "after-lunch",
      "{not json",
      "[]",
      '{"jobId":"","point":"after-charge","seed":1}',
      '{"jobId":"legacy","point":"after-lunch","seed":1}',
      '{"jobId":"legacy","point":"after-charge","seed":-1}',
      '{"jobId":"legacy","point":"after-charge","seed":1.5}',
      '{"jobId":"legacy","point":"after-charge"}',
      '{"jobId":"legacy","point":"after-charge","seed":1,"extra":true}',
    ]) {
      assert.throws(() => readCrashPlan({ [CRASH_POINT_ENV]: text }), RangeError, text);
    }
    assert.throws(() => parseCrashPlan("nope"), /AFTERLIFE_CRASH_POINT must be a crash point name/);
  });

  it("knows a plan when it sees one", () => {
    assert.equal(isCrashPlan(PLAN), true);
    assert.equal(isCrashPlan({ ...PLAN, jobId: 1 }), false);
    assert.equal(isCrashPlan(null), false);
  });
});

describe("markers", () => {
  it("are one JSON line naming the point and the process", () => {
    assert.equal(markerLine("after-reserve", 42), '{"crashpoint":"after-reserve","pid":42}\n');
    assert.deepEqual(parseMarker('{"crashpoint":"after-reserve","pid":42}'), {
      crashpoint: "after-reserve",
      pid: 42,
    });
  });

  it("are not confused with other lines", () => {
    for (const line of [
      "",
      "plain text",
      "[1]",
      '{"event":"order_finished"}',
      '{"crashpoint":"after-lunch","pid":42}',
      '{"crashpoint":"after-reserve","pid":"42"}',
      '{"crashpoint":"after-reserve"}',
    ]) {
      assert.equal(parseMarker(line), undefined, line);
    }
  });
});

describe("holdReplyAt", () => {
  it("asks the service to hold its reply when the plan names the point", () => {
    const plan: CrashPlan = { ...PLAN, point: "after-charge-before-ack" };
    assert.deepEqual(holdReplyAt("after-charge-before-ack", envFor(plan)), { holdReply: holdToken(plan) });
  });

  it("changes nothing when the plan names another point or there is no plan", () => {
    const plan: CrashPlan = { ...PLAN, point: "after-charge-before-ack" };
    assert.equal(holdReplyAt("after-shipment-before-ack", envFor(plan)), undefined);
    assert.equal(holdReplyAt("after-charge-before-ack", envFor(PLAN)), undefined);
    assert.equal(holdReplyAt("after-charge-before-ack", {}), undefined);
  });

  it("reads the process environment by default", () => {
    assert.equal(holdReplyAt("after-charge-before-ack"), undefined);
  });
});

describe("crashpoint", () => {
  function recorder() {
    const written: string[] = [];
    let holds = 0;
    return {
      written,
      holds: () => holds,
      hooks: {
        write: (text: string) => {
          written.push(text);
        },
        pid: 4242,
        hold: async () => {
          holds++;
        },
      },
    };
  }

  it("prints the marker and holds when the plan names the point", async () => {
    const seen = recorder();
    await crashpoint("after-charge", { ...seen.hooks, env: envFor(PLAN) });
    assert.deepEqual(seen.written, ['{"crashpoint":"after-charge","pid":4242}\n']);
    assert.equal(seen.holds(), 1);
  });

  it("is a no-op at every other point and without a plan", async () => {
    const seen = recorder();
    await crashpoint("after-reserve", { ...seen.hooks, env: envFor(PLAN) });
    await crashpoint("before-done", { ...seen.hooks, env: envFor({ ...PLAN, point: "after-charge-before-ack" }) });
    await crashpoint("after-charge", { ...seen.hooks, env: {} });
    await crashpoint("after-charge");
    assert.deepEqual(seen.written, []);
    assert.equal(seen.holds(), 0);
  });

  it("writes the marker to stdout with this process's id by default", async () => {
    let holds = 0;
    const hooks = {
      env: { [CRASH_POINT_ENV]: "after-email" },
      hold: async () => {
        holds++;
      },
    };
    // The marker is written before crashpoint's first await, so stdout is only mocked for that moment.
    const write = mock.method(process.stdout, "write", () => true);
    let paused: Promise<void>;
    try {
      paused = crashpoint("after-email", hooks);
    } finally {
      write.mock.restore();
    }
    await paused;
    assert.equal(holds, 1);
    assert.equal(write.mock.callCount(), 1);
    assert.equal(
      write.mock.calls[0]?.arguments[0],
      `{"crashpoint":"after-email","pid":${process.pid}}\n`,
    );
  });

  it("refuses a malformed plan instead of ignoring it", async () => {
    await assert.rejects(crashpoint("after-charge", { env: { [CRASH_POINT_ENV]: "after-lunch" } }), RangeError);
  });
});

describe("holdUntilKilled", () => {
  it("never resolves, and ends the process itself if nobody kills it in time", async () => {
    const exits: number[] = [];
    const held = holdUntilKilled(5, (code) => exits.push(code));
    await waitFor(async () => exits.length > 0);
    assert.deepEqual(exits, [HOLD_EXPIRED_EXIT_CODE]);
    assert.equal(await Promise.race([held, Promise.resolve("still holding")]), "still holding");
  });
});
