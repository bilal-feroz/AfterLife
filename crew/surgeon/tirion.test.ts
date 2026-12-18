import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isMainModule, logLine, nonEmpty, positiveInteger } from "./support.ts";
import {
  costUsdOf,
  createTirionProfile,
  deniesShellTool,
  parseTirionResult,
  passEnvNames,
  surgeonSessionName,
  tirionArgs,
  tirionCommand,
  tirionEnv,
  tirionExtraArgs,
} from "./tirion.ts";

const run = { taskFile: "/w/.afterlife/task.md", worktree: "/w", sessionName: "surgeon-2026-12-18-legacy", timeoutSeconds: 900 };

describe("tirion profile", () => {
  it("names the session after the night and the job", () => {
    assert.equal(surgeonSessionName("2026-12-18", "legacy"), "surgeon-2026-12-18-legacy");
  });

  it("passes the spec's flags", () => {
    assert.deepEqual(tirionArgs(run), [
      "--prompt", "@/w/.afterlife/task.md",
      "--format", "result-json",
      "--access", "workspace",
      "--prompt-permission-mode", "fail-on-ask",
      "--timeout", "900",
      "--cd", "/w",
      "--session-id", "surgeon-2026-12-18-legacy",
      "--resume-existing",
    ]);
  });

  it("passes only TIRION_HOME and the variables TIRION_PASS_ENV names", () => {
    const env = {
      TIRION_PASS_ENV: " ANTHROPIC_API_KEY, ,bad name,MISSING,ANTHROPIC_API_KEY",
      ANTHROPIC_API_KEY: "key",
      SECRET_NOT_PASSED: "no",
    };
    assert.deepEqual(passEnvNames(env), ["ANTHROPIC_API_KEY", "MISSING"]);
    assert.deepEqual(tirionEnv(env, "/home/ada"), { ANTHROPIC_API_KEY: "key", TIRION_HOME: join("/home/ada", ".tirion") });
    assert.deepEqual(tirionEnv({ TIRION_HOME: "/t" }), { TIRION_HOME: "/t" });
    assert.deepEqual(passEnvNames({}), []);
  });

  it("runs TIRION_BIN, through this Node when it is a .ts file", () => {
    assert.deepEqual(tirionCommand({}), { command: "tirion", prefixArgs: [] });
    assert.deepEqual(tirionCommand({ TIRION_BIN: "/opt/tirion" }), { command: "/opt/tirion", prefixArgs: [] });
    assert.deepEqual(tirionCommand({ TIRION_BIN: "crew/surgeon/fake-tirion.ts" }), {
      command: process.execPath,
      prefixArgs: [resolve("crew/surgeon/fake-tirion.ts")],
    });
  });

  it("builds a shell subagent profile with a timeout past Tirion's own", () => {
    const profile = createTirionProfile(run, { TIRION_BIN: "tirion-x", TIRION_HOME: "/t" });
    assert.equal(profile.command, "tirion-x");
    assert.equal(profile.runtime, "code-agent");
    assert.deepEqual(profile.args, tirionArgs(run));
    assert.deepEqual(profile.env, { TIRION_HOME: "/t" });
    assert.equal(profile.timeoutMs, (900 + 120) * 1000);
  });
});

describe("TIRION_EXTRA_ARGS", () => {
  it("is empty when unset or blank", () => {
    assert.deepEqual(tirionExtraArgs({}), []);
    assert.deepEqual(tirionExtraArgs({ TIRION_EXTRA_ARGS: "  " }), []);
    assert.deepEqual(tirionExtraArgs({ TIRION_EXTRA_ARGS: "[]" }), []);
  });

  it("reads a JSON array of strings", () => {
    assert.deepEqual(tirionExtraArgs({ TIRION_EXTRA_ARGS: ' ["--deny-tool", "shell"] ' }), ["--deny-tool", "shell"]);
  });

  it("is appended after the Surgeon's own flags", () => {
    const profile = createTirionProfile(run, { TIRION_BIN: "tirion-x", TIRION_EXTRA_ARGS: '["--deny-tool","shell"]' });
    assert.deepEqual(profile.args, [...tirionArgs(run), "--deny-tool", "shell"]);
  });

  it("fails loudly on anything else", () => {
    const invalid = ["--deny-tool shell", "[\"--deny-tool\",", '"--deny-tool"', '{"deny":"shell"}', "[1]", '["--deny-tool",null]', '[""]'];
    for (const value of invalid) {
      assert.throws(
        () => tirionExtraArgs({ TIRION_EXTRA_ARGS: value }),
        (error: unknown) =>
          error instanceof TypeError && error.message.startsWith("TIRION_EXTRA_ARGS must be a JSON array of non-empty strings"),
        value,
      );
    }
    assert.throws(() => createTirionProfile(run, { TIRION_EXTRA_ARGS: "shell" }), /TIRION_EXTRA_ARGS/);
  });

  it("knows when the shell tool is turned off", () => {
    assert.equal(deniesShellTool(["--deny-tool", "shell"]), true);
    assert.equal(deniesShellTool(["--deny-tool=shell"]), true);
    assert.equal(deniesShellTool(["--deny-tool", "web, shell"]), true);
    assert.equal(deniesShellTool(["--deny-tool", "web"]), false);
    assert.equal(deniesShellTool(["--deny-tool"]), false);
    assert.equal(deniesShellTool(["shell"]), false);
    assert.equal(deniesShellTool([]), false);
  });
});

describe("tirion result", () => {
  const result = {
    session_id: "sess_1",
    final_text: "Fixed it.",
    outcome: { status: "completed" },
    usage: { turn: { estimated_usd_micros: 10 }, session: { estimated_usd_micros: 4_173_730 } },
  };

  it("reads the session, text, outcome and session cost", () => {
    assert.deepEqual(parseTirionResult(`\uFEFF${JSON.stringify(result)}\n`), {
      sessionId: "sess_1",
      finalText: "Fixed it.",
      outcome: { status: "completed" },
      costUsd: 4.17373,
    });
  });

  it("finds the result as the last JSON line after other output", () => {
    const text = `starting\n{"not":"it"}\n${JSON.stringify({ ...result, outcome: { status: "incomplete", reason: "x" } })}\nbye`;
    assert.deepEqual(parseTirionResult(text)?.outcome, { status: "incomplete", reason: "x" });
  });

  it("tolerates missing fields and reports no result for non-JSON", () => {
    assert.deepEqual(parseTirionResult("{}"), {
      sessionId: undefined,
      finalText: "",
      outcome: { status: "unknown" },
      costUsd: 0,
    });
    assert.equal(parseTirionResult("crashed"), undefined);
    assert.equal(parseTirionResult(""), undefined);
    assert.equal(costUsdOf({ turn: { estimated_usd_micros: 500_000 } }), 0.5);
    assert.equal(costUsdOf("nope"), 0);
    assert.equal(costUsdOf({ session: {} }), 0);
  });
});

describe("support", () => {
  it("reads positive whole numbers with a fallback", () => {
    assert.equal(positiveInteger({}, "N", 7), 7);
    assert.equal(positiveInteger({ N: " 12 " }, "N", 7), 12);
    assert.throws(() => positiveInteger({ N: "0" }, "N", 7), RangeError);
    assert.throws(() => positiveInteger({ N: "1.5" }, "N", 7), RangeError);
    assert.equal(nonEmpty("  "), undefined);
  });

  it("logs one JSON object per line and knows its entry script", () => {
    const lines: string[] = [];
    logLine({ event: "x", n: 1 }, (text) => lines.push(text));
    assert.deepEqual(lines, ['{"event":"x","n":1}\n']);
    const file = resolve("crew/surgeon/x.ts");
    assert.equal(isMainModule(pathToFileURL(file).href, file), true);
    assert.equal(isMainModule(pathToFileURL(file).href, resolve("crew/surgeon/y.ts")), false);
  });
});
