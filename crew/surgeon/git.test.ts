import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execCommand, mustSucceed } from "./exec.ts";
import { commitAll, hasChanges, isCrewStatePath, parseLsRemote, parseStatusPaths, splitNul } from "./git.ts";

const IDENTITY = { name: "Surgeon", email: "surgeon@example.invalid" };

function git(cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(execCommand, "git", args, { cwd });
}

async function seedRepo(dir: string, ignoreCrewState: boolean): Promise<void> {
  await git(dir, ["init", "--quiet", "-b", "main"]);
  const config = [
    ["core.autocrlf", "false"],
    ["commit.gpgsign", "false"],
    ["user.name", "Seed"],
    ["user.email", "seed@example.invalid"],
  ];
  for (const [key, value] of config) {
    await git(dir, ["config", key, value]);
  }
  writeFileSync(join(dir, "job.ts"), "before\n");
  if (ignoreCrewState) {
    writeFileSync(join(dir, ".gitignore"), ".afterlife/\n");
  }
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", "seed"]);
}

function writeCrewState(dir: string): void {
  mkdirSync(join(dir, ".afterlife"), { recursive: true });
  writeFileSync(join(dir, ".afterlife", "surgeon-task.md"), "# Surgery\n");
}

for (const ignoreCrewState of [true, false]) {
  const listed = ignoreCrewState ? "lists" : "does not list";

  describe(`git steps when .gitignore ${listed} .afterlife/`, () => {
    let dir: string;

    beforeEach(async () => {
      dir = mkdtempSync(join(tmpdir(), "afterlife-surgeon-git-"));
      await seedRepo(dir, ignoreCrewState);
    });

    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    it("commits the job's changes and never the crew's state", async () => {
      writeFileSync(join(dir, "job.ts"), "after\n");
      writeFileSync(join(dir, "job.test.ts"), "test\n");
      writeCrewState(dir);
      assert.equal(await hasChanges(execCommand, dir), true);

      const sha = await commitAll(execCommand, dir, "fix: the job\n", IDENTITY);

      const files = await git(dir, ["show", "--name-only", "--format=", sha]);
      assert.deepEqual(files.trim().split("\n").sort(), ["job.test.ts", "job.ts"]);
      assert.equal((await git(dir, ["log", "-n", "1", "--format=%an <%ae>", sha])).trim(), "Surgeon <surgeon@example.invalid>");
      assert.equal((await git(dir, ["diff", "--cached", "--name-only"])).trim(), "");
      assert.equal(await hasChanges(execCommand, dir), false);
    });

    it("sees no changes when only the crew's state changed", async () => {
      writeCrewState(dir);
      assert.equal(await hasChanges(execCommand, dir), false);
    });

    it("sees a deleted file as a change", async () => {
      rmSync(join(dir, "job.ts"));
      assert.equal(await hasChanges(execCommand, dir), true);
      const sha = await commitAll(execCommand, dir, "fix: drop the job\n", IDENTITY);
      assert.equal((await git(dir, ["show", "--name-status", "--format=", sha])).trim(), "D\tjob.ts");
    });
  });
}

describe("git output parsing", () => {
  it("knows the crew's state paths", () => {
    assert.equal(isCrewStatePath(".afterlife"), true);
    assert.equal(isCrewStatePath(".afterlife/surgeon-task.md"), true);
    assert.equal(isCrewStatePath(".afterlife-not/x.ts"), false);
    assert.equal(isCrewStatePath("shop/.afterlife/x.ts"), false);
  });

  it("splits NUL-separated output and reads status paths", () => {
    assert.deepEqual(splitNul("a\0b c\0\0"), ["a", "b c"]);
    assert.deepEqual(parseStatusPaths(" M job.ts\0?? .afterlife/task.md\0D  old name.ts\0"), [
      "job.ts",
      ".afterlife/task.md",
      "old name.ts",
    ]);
    assert.deepEqual(parseStatusPaths(""), []);
  });

  it("reads the commit git ls-remote printed", () => {
    assert.equal(parseLsRemote(""), undefined);
    assert.equal(parseLsRemote("abc123\trefs/heads/night/x\n"), "abc123");
  });
});
