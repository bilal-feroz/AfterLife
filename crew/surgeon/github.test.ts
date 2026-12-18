import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Exec, ExecOptions } from "./exec.ts";
import { mustSucceed } from "./exec.ts";
import { ghPullRequests, parsePrList, parsePrUrl } from "./github.ts";

type Call = { command: string; args: readonly string[]; options?: ExecOptions };

function fakeExec(stdout: string, code = 0): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (command, args, options) => {
    calls.push({ command, args, options });
    return { code, stdout, stderr: code === 0 ? "" : "boom" };
  };
  return { exec, calls };
}

describe("github pull requests", () => {
  it("parses gh pr list and gh pr create output", () => {
    assert.equal(parsePrList("[]"), undefined);
    assert.equal(parsePrList(""), undefined);
    assert.equal(parsePrList('[{"number":42}]'), 42);
    assert.throws(() => parsePrList("{}"), TypeError);
    assert.throws(() => parsePrList('[{"id":1}]'), TypeError);
    assert.equal(parsePrUrl("https://github.com/o/r/pull/17\n"), 17);
    assert.throws(() => parsePrUrl("nope"), TypeError);
  });

  it("looks with gh pr list --head before acting", async () => {
    const { exec, calls } = fakeExec('[{"number":9}]');
    const prs = ghPullRequests({ cwd: "/repo", exec });
    assert.equal(await prs.find("night/2026-12-18/legacy"), 9);
    assert.equal(calls[0].command, "gh");
    assert.deepEqual(calls[0].args.slice(0, 4), ["pr", "list", "--head", "night/2026-12-18/legacy"]);
    assert.equal(calls[0].options?.cwd, "/repo");
  });

  it("creates with the body on standard input", async () => {
    const { exec, calls } = fakeExec("https://github.com/o/r/pull/12\n");
    const prs = ghPullRequests({ cwd: "/repo", bin: "gh2", exec });
    const number = await prs.create({ branch: "b", base: "main", title: "t", body: "the body" });
    assert.equal(number, 12);
    assert.equal(calls[0].command, "gh2");
    assert.deepEqual(calls[0].args, ["pr", "create", "--head", "b", "--base", "main", "--title", "t", "--body-file", "-"]);
    assert.equal(calls[0].options?.input, "the body");
  });

  it("turns a failed command into an error", async () => {
    const { exec } = fakeExec("", 1);
    await assert.rejects(mustSucceed(exec, "gh", ["pr", "list"]), /gh pr list exited with 1: boom/);
  });
});
