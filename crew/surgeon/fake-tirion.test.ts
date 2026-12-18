import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  costMicrosFrom,
  DEFAULT_COST_MICROS,
  fakeAttempts,
  fakeSessionId,
  FIXTURES_DIR,
  jobIdOf,
  parseFakeArgs,
  runFakeTirion,
} from "./fake-tirion.ts";

const SESSION = "surgeon-2026-12-18-legacy";
const JOB_FILE = join("shop", "jobs", "legacy", "fulfil-order.ts");

describe("fake tirion", () => {
  let dir: string;
  let worktree: string;
  let taskFile: string;
  let home: string;

  function argv(session = SESSION, resume = true): string[] {
    const args = ["--prompt", `@${taskFile}`, "--format", "result-json", "--access", "workspace"];
    args.push("--prompt-permission-mode", "fail-on-ask", "--timeout", "60", "--cd", worktree, "--session-id", session);
    return resume ? [...args, "--resume-existing"] : args;
  }

  function jobText(): string {
    return readFileSync(join(worktree, JOB_FILE), "utf8");
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-fake-tirion-"));
    worktree = join(dir, "worktree");
    home = join(dir, "home");
    mkdirSync(join(worktree, "shop", "jobs", "legacy"), { recursive: true });
    copyFileSync(join(FIXTURES_DIR, "legacy-job.before.txt"), join(worktree, JOB_FILE));
    taskFile = join(worktree, "task.md");
    writeFileSync(taskFile, "# Surgery\n");
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("applies the job's patch and prints a Tirion-shaped result", () => {
    const run = runFakeTirion(argv(), { TIRION_HOME: home, FAKE_TIRION_COST_MICROS: "500000" });
    assert.equal(run.exitCode, 0);
    const json = JSON.parse(run.stdout) as Record<string, unknown>;
    assert.equal(json.session_id, fakeSessionId(SESSION));
    assert.deepEqual(json.outcome, { status: "completed" });
    assert.deepEqual((json.usage as { session: unknown }).session, {
      estimated_usd_micros: 500000,
      input_tokens: 0,
      output_tokens: 0,
    });
    assert.equal(jobText(), readFileSync(join(FIXTURES_DIR, "legacy-job.after.txt"), "utf8"));
    const again = runFakeTirion(argv(), { TIRION_HOME: home });
    assert.match((JSON.parse(again.stdout) as { final_text: string }).final_text, /already in place/);
    assert.equal(fakeAttempts(home, SESSION), 2);
  });

  it("reports the cost FAKE_TIRION_COST_MICROS names, 0 included, else its default", () => {
    assert.equal(costMicrosFrom({ FAKE_TIRION_COST_MICROS: "0" }), 0);
    assert.equal(costMicrosFrom({ FAKE_TIRION_COST_MICROS: " 250000 " }), 250_000);
    assert.equal(costMicrosFrom({}), DEFAULT_COST_MICROS);
    assert.equal(costMicrosFrom({ FAKE_TIRION_COST_MICROS: " " }), DEFAULT_COST_MICROS);
    assert.equal(costMicrosFrom({ FAKE_TIRION_COST_MICROS: "-1" }), DEFAULT_COST_MICROS);
    assert.equal(costMicrosFrom({ FAKE_TIRION_COST_MICROS: "1.5" }), DEFAULT_COST_MICROS);
    const free = runFakeTirion(argv(), { TIRION_HOME: home, FAKE_TIRION_COST_MICROS: "0" });
    assert.equal(free.exitCode, 0);
    assert.equal((JSON.parse(free.stdout) as { usage: { session: { estimated_usd_micros: number } } }).usage.session.estimated_usd_micros, 0);
  });

  it("exits 75 for the first FAKE_TIRION_FAIL_TIMES runs of a session", () => {
    const env = { TIRION_HOME: home, FAKE_TIRION_FAIL_TIMES: "1" };
    const lost = runFakeTirion(argv(), env);
    assert.equal(lost.exitCode, 75);
    assert.deepEqual((JSON.parse(lost.stdout) as { outcome: unknown }).outcome, {
      status: "incomplete",
      reason: "provider_connection_lost",
    });
    assert.equal(runFakeTirion(argv(), env).exitCode, 0);
  });

  it("refuses to reopen a session without --resume-existing", () => {
    assert.equal(runFakeTirion(argv(SESSION, false), { TIRION_HOME: home }).exitCode, 0);
    const refused = runFakeTirion(argv(SESSION, false), { TIRION_HOME: home });
    assert.equal(refused.exitCode, 1);
    assert.match(refused.stderr, /pass --resume-existing/);
  });

  it("reports a patch that does not apply, or is missing or malformed", () => {
    writeFileSync(join(worktree, JOB_FILE), "something else\n");
    const conflict = runFakeTirion(argv(), { TIRION_HOME: home });
    assert.equal(conflict.exitCode, 1);
    assert.deepEqual((JSON.parse(conflict.stdout) as { outcome: unknown }).outcome, { status: "failed", reason: "patch_failed" });
    assert.match(conflict.stderr, /patch does not apply/);
    assert.equal(runFakeTirion(argv("surgeon-2026-12-18-nope"), { TIRION_HOME: home }).exitCode, 1);
    const malformed = join(dir, "bad.patch.json");
    writeFileSync(malformed, "{}");
    assert.match(runFakeTirion(argv(), { TIRION_HOME: home, FAKE_TIRION_PATCH: malformed }).stderr, /no files list/);
    writeFileSync(malformed, JSON.stringify({ files: [{ path: 1 }] }));
    assert.match(runFakeTirion(argv(), { TIRION_HOME: home, FAKE_TIRION_PATCH: malformed }).stderr, /malformed entry/);
  });

  it("rejects what Tirion would reject", () => {
    assert.equal(runFakeTirion(argv(), {}).exitCode, 2);
    rmSync(taskFile);
    assert.match(runFakeTirion(argv(), { TIRION_HOME: home }).stderr, /no task file/);
    assert.match(runFakeTirion(["--wat"], { TIRION_HOME: home }).stderr, /unknown flag --wat/);
    assert.throws(() => parseFakeArgs(["--prompt"]), /needs a value/);
    assert.throws(() => parseFakeArgs(["--prompt", "task.md"]), /@<path>/);
    assert.throws(() => parseFakeArgs(["--prompt", "@t.md", "--format", "text"]), /result-json/);
    assert.throws(() => parseFakeArgs(["--prompt", "@t.md", "--format", "result-json"]), /--cd is required/);
  });

  it("accepts --deny-tool, which TIRION_EXTRA_ARGS may add", () => {
    const run = runFakeTirion([...argv(), "--deny-tool", "shell"], { TIRION_HOME: home });
    assert.equal(run.exitCode, 0);
    assert.throws(() => parseFakeArgs(["--deny-tool"]), /--deny-tool needs a value/);
  });

  it("reads the job id from the session name", () => {
    assert.equal(jobIdOf(SESSION), "legacy");
    assert.equal(jobIdOf("build-t09"), undefined);
    assert.match(fakeSessionId(SESSION), /^sess_[0-9a-f]{16}$/);
    assert.equal(fakeAttempts(home, "never-ran"), 0);
  });
});
