import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { Exec, ExecOptions } from "../surgeon/exec.ts";
import {
  commentBodies,
  ghGate,
  hasLabel,
  labelNames,
  parsePrView,
  READY_LABEL,
  READY_LABEL_COLOR,
  READY_LABEL_DESCRIPTION,
} from "./github.ts";

type Call = { command: string; args: readonly string[]; options?: ExecOptions };

/** An exec that answers each `gh` call from `answer(args)`; a `null` answer fails the call. */
function fakeExec(answer: (args: readonly string[]) => string | null): { exec: Exec; calls: Call[] } {
  const calls: Call[] = [];
  const exec: Exec = async (command, args, options) => {
    calls.push({ command, args, options });
    const stdout = answer(args);
    return stdout === null ? { code: 1, stdout: "", stderr: "boom" } : { code: 0, stdout, stderr: "" };
  };
  return { exec, calls };
}

describe("gatekeeper github", () => {
  it("parses gh pr view output", () => {
    const viewed = {
      state: "OPEN",
      labels: [{ name: "bug" }, { id: 1 }, "x"],
      comments: [{ author: { login: "a" }, body: "first" }, { body: 2 }, { body: "second" }],
    };
    assert.deepEqual(parsePrView(`${JSON.stringify(viewed)}\n`), { state: "OPEN", labels: ["bug"], comments: ["first", "second"] });
    assert.deepEqual(parsePrView('{"state":"MERGED"}'), { state: "MERGED", labels: [], comments: [] });
    assert.throws(() => parsePrView(""), /gh pr view printed no pull request state/);
    assert.throws(() => parsePrView('{"state":"DRAFT","labels":[]}'), TypeError);
    assert.throws(() => parsePrView("nope"), /gh pr view printed no JSON: nope/);
  });

  it("reads label names and compares them without case", () => {
    assert.deepEqual(labelNames([{ name: "a" }, { name: 2 }, null]), ["a"]);
    assert.deepEqual(labelNames("a"), []);
    assert.deepEqual(commentBodies([{ body: "b" }, { body: null }, 3]), ["b"]);
    assert.deepEqual(commentBodies({ body: "b" }), []);
    assert.equal(hasLabel(["Ready-For-Human"], READY_LABEL), true);
    assert.equal(hasLabel(["ready"], READY_LABEL), false);
  });

  it("views a pull request with gh pr view in the repository", async () => {
    const { exec, calls } = fakeExec(() => '{"state":"CLOSED","labels":[],"comments":[]}');
    const github = ghGate({ cwd: "/repo", exec });
    assert.deepEqual(await github.view(101), { state: "CLOSED", labels: [], comments: [] });
    assert.equal(calls[0].command, "gh");
    assert.deepEqual(calls[0].args, ["pr", "view", "101", "--json", "state,labels,comments"]);
    assert.equal(calls[0].options?.cwd, "/repo");
  });

  it("squash-merges only the commit it checked, with the note as the commit body on standard input", async () => {
    const { exec, calls } = fakeExec(() => "");
    await ghGate({ cwd: "/repo", bin: "gh2", exec }).merge(101, "abc123", "the note");
    assert.equal(calls[0].command, "gh2");
    assert.deepEqual(calls[0].args, ["pr", "merge", "101", "--squash", "--match-head-commit", "abc123", "--body-file", "-"]);
    assert.equal(calls[0].options?.input, "the note");
    assert.equal(calls[0].options?.cwd, "/repo");
  });

  it("comments with the body on standard input", async () => {
    const { exec, calls } = fakeExec(() => "https://github.com/o/r/pull/101#issuecomment-1\n");
    await ghGate({ cwd: "/repo", exec }).comment(101, "a note | with a pipe");
    assert.deepEqual(calls[0].args, ["pr", "comment", "101", "--body-file", "-"]);
    assert.equal(calls[0].options?.input, "a note | with a pipe");
  });

  it("creates the label when the repository lacks it, then adds it", async () => {
    const { exec, calls } = fakeExec((args) => (args[0] === "label" && args[1] === "list" ? '[{"name":"bug"}]' : ""));
    await ghGate({ cwd: "/repo", exec }).addLabel(101, READY_LABEL);
    assert.deepEqual(
      calls.map((call) => call.args),
      [
        ["label", "list", "--json", "name", "--limit", "1000"],
        ["label", "create", READY_LABEL, "--color", READY_LABEL_COLOR, "--description", READY_LABEL_DESCRIPTION],
        ["pr", "edit", "101", "--add-label", READY_LABEL],
      ],
    );
    // The label promises what the Gatekeeper checked before it: every CI check passed and the quality gate is OK.
    assert.match(READY_LABEL_DESCRIPTION, /^CI passed, quality gate OK, /);
    assert.match(READY_LABEL_DESCRIPTION, /crash matrix green/);
  });

  it("only adds the label when the repository has it", async () => {
    const { exec, calls } = fakeExec((args) => (args[1] === "list" ? '[{"name":"Ready-For-Human"}]' : ""));
    await ghGate({ cwd: "/repo", exec }).addLabel(7, READY_LABEL);
    assert.deepEqual(
      calls.map((call) => call.args.slice(0, 2)),
      [
        ["label", "list"],
        ["pr", "edit"],
      ],
    );
  });

  it("turns a failed gh call or unreadable output into an error", async () => {
    const failing = fakeExec(() => null);
    await assert.rejects(ghGate({ cwd: "/repo", exec: failing.exec }).merge(5, "abc", "note"), /gh pr merge 5 --squash .* exited with 1: boom/);
    await assert.rejects(ghGate({ cwd: "/repo", exec: failing.exec }).comment(5, "note"), /gh pr comment 5 --body-file - exited with 1: boom/);
    const garbled = fakeExec(() => "not json");
    await assert.rejects(ghGate({ cwd: "/repo", exec: garbled.exec }).addLabel(5, READY_LABEL), /gh label list printed no JSON/);
  });
});
