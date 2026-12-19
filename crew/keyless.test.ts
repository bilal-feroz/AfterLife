import { afterEach, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startFakeSonar } from "./gatekeeper/fake-sonar.ts";
import { createSonarClient, sonarConfig } from "./gatekeeper/sonar.ts";
import {
  ensureThrowawayClone,
  FAKE_TIRION_SCRIPT,
  fileGitHub,
  gateRecordsDir,
  handsFor,
  handsRepo,
  isWholeClone,
  keylessEnv,
  keylessPaths,
  keylessSonarRoutes,
  liveHands,
  modeOf,
  readPullRequests,
  remoteHead,
} from "./keyless.ts";
import { execCommand, mustSucceed } from "./surgeon/exec.ts";

const NIGHT = "2026-12-19";

function git(cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(execCommand, "git", args, { cwd });
}

/** A small repository on `main` with one commit, standing in for the real checkout. */
async function seedSource(dir: string): Promise<void> {
  mkdirSync(dir, { recursive: true });
  await git(dir, ["init", "--quiet", "-b", "main"]);
  for (const [key, value] of [
    ["commit.gpgsign", "false"],
    ["user.name", "Seed"],
    ["user.email", "seed@example.invalid"],
  ]) {
    await git(dir, ["config", key, value]);
  }
  writeFileSync(join(dir, "README.md"), "seed\n");
  writeFileSync(join(dir, ".gitignore"), ".afterlife/\n");
  await git(dir, ["add", "-A"]);
  await git(dir, ["commit", "--quiet", "-m", "seed"]);
}

describe("the crew's mode", () => {
  it("is keyless unless AFTERLIFE_LIVE says live", () => {
    assert.equal(modeOf({}), "keyless");
    assert.equal(modeOf({ AFTERLIFE_LIVE: "" }), "keyless");
    assert.equal(modeOf({ AFTERLIFE_LIVE: "0" }), "keyless");
    assert.equal(modeOf({ AFTERLIFE_LIVE: "false" }), "keyless");
    assert.equal(modeOf({ AFTERLIFE_LIVE: "1" }), "live");
    assert.equal(modeOf({ AFTERLIFE_LIVE: "TRUE" }), "live");
    assert.throws(() => modeOf({ AFTERLIFE_LIVE: "yes please" }), /AFTERLIFE_LIVE must be 1 or 0/);
  });

  it("keeps a keyless night's stand-ins under .afterlife/night/<night>, and a live one works in the checkout", () => {
    const root = join("x", "crew");
    const paths = keylessPaths(root, NIGHT);
    assert.equal(paths.dir, join(root, ".afterlife", "night", NIGHT));
    assert.equal(paths.repo, join(paths.dir, "repo"));
    assert.equal(paths.remote, join(paths.dir, "remote.git"));
    assert.equal(paths.github, join(paths.dir, "github.json"));
    assert.equal(handsRepo("keyless", root, NIGHT), paths.repo);
    assert.equal(handsRepo("live", root, NIGHT), root);
    assert.equal(gateRecordsDir(root), join(root, ".afterlife", "gate"));
    assert.throws(() => keylessPaths(root, "tonight"), RangeError);
  });

  it("points the keyless crew at the fake Tirion and the bare remote, and sends no token to a stand-in", () => {
    const paths = keylessPaths("crew", NIGHT);
    const env = keylessEnv({ SONAR_TOKEN: "secret", PATH: "/bin", TIRION_BIN: "tirion" }, paths, "trunk");
    assert.equal(env.TIRION_BIN, FAKE_TIRION_SCRIPT);
    assert.ok(existsSync(FAKE_TIRION_SCRIPT));
    assert.equal(env.TIRION_HOME, paths.tirionHome);
    assert.equal(env.TIRION_PASS_ENV, "FAKE_TIRION_FAIL_TIMES,FAKE_TIRION_PATCH,FAKE_TIRION_COST_MICROS");
    assert.equal(env.AFTERLIFE_GIT_REMOTE, "origin");
    assert.equal(env.AFTERLIFE_BASE_BRANCH, "trunk");
    assert.equal(env.AFTERLIFE_MERGE, "auto");
    assert.equal(env.SONAR_TOKEN, undefined);
    assert.equal(env.PATH, "/bin");
    assert.equal(keylessEnv({ AFTERLIFE_MERGE: "human" }, paths, "main").AFTERLIFE_MERGE, "human");
    // The fake Tirion's cost is no money spent: 0 unless the setting names one.
    assert.equal(env.FAKE_TIRION_COST_MICROS, "0");
    assert.equal(keylessEnv({ FAKE_TIRION_COST_MICROS: "250000" }, paths, "main").FAKE_TIRION_COST_MICROS, "250000");
  });

  it("leaves the live merge to a person unless told otherwise", async () => {
    const hands = liveHands("checkout", { SONAR_TOKEN: "t" });
    assert.equal(hands.mode, "live");
    assert.equal(hands.repo, "checkout");
    assert.equal(hands.env.AFTERLIFE_MERGE, "human");
    assert.equal(hands.pullRequests, undefined, "the GitHub CLI");
    assert.equal(hands.github, undefined, "the GitHub CLI");
    const sonar = await hands.sonar();
    assert.equal(sonar.env.SONAR_TOKEN, "t");
    await sonar.close();
    assert.equal(liveHands("checkout", { AFTERLIFE_MERGE: "auto" }).env.AFTERLIFE_MERGE, "auto");
    assert.equal((await handsFor("live", "checkout", {}, NIGHT)).repo, "checkout");
  });
});

describe("the fake GitHub", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-fake-github-"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("keeps pull requests in a file: opened, found, commented on, labelled once and merged once", async () => {
    const path = join(dir, "github.json");
    const github = fileGitHub(path);
    assert.deepEqual(readPullRequests(path), []);
    assert.equal(await github.find("night/x"), undefined);
    const first = await github.create({ branch: "night/x", base: "main", title: "fix", body: "body" });
    const second = await github.create({ branch: "night/y", base: "main", title: "fix y", body: "body" });
    assert.deepEqual([first, second], [1, 2]);
    assert.equal(await github.find("night/y"), 2);

    await github.comment(1, "a note");
    await github.addLabel(1, "ready-for-human");
    await github.addLabel(1, "Ready-For-Human");
    assert.deepEqual(await github.view(1), { state: "OPEN", labels: ["ready-for-human"], comments: ["a note"] });

    await github.merge(1, "abc123", "squash body");
    assert.equal((await github.view(1)).state, "MERGED");
    assert.deepEqual(readPullRequests(path)[0].merged, { headSha: "abc123", body: "squash body" });
    await assert.rejects(github.merge(1, "abc123", "again"), /pull request #1 is MERGED/);
    await assert.rejects(github.view(9), /no pull request #9/);
    await assert.rejects(github.comment(9, "x"), /no pull request #9/);

    // Another instance on the same file sees the same pull requests: the state is on disk.
    assert.equal(await fileGitHub(path).find("night/x"), 1);
  });

  it("refuses a file that holds no pull requests", () => {
    const path = join(dir, "github.json");
    writeFileSync(path, "{}");
    assert.throws(() => readPullRequests(path), TypeError);
  });
});

describe("a throwaway clone and the fake SonarQube", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "afterlife-keyless-"));
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  it("clones the checkout with a local bare remote, reuses them, and passes what the remote holds", async () => {
    const source = join(dir, "source");
    await seedSource(source);
    const paths = keylessPaths(source, NIGHT);
    const request = { source, repo: paths.repo, remote: paths.remote };

    assert.deepEqual(await ensureThrowawayClone(request), { base: "main" });
    const head = (await git(source, ["rev-parse", "main"])).trim();
    assert.equal(await remoteHead(execCommand, paths.remote, "main"), head);
    assert.equal((await git(paths.repo, ["remote", "get-url", "origin"])).trim(), paths.remote);
    assert.equal(await remoteHead(execCommand, paths.remote, "nothing-here"), null);

    writeFileSync(join(paths.repo, "made-by-the-crew.txt"), "kept\n");
    assert.deepEqual(await ensureThrowawayClone(request), { base: "main" });
    assert.ok(existsSync(join(paths.repo, "made-by-the-crew.txt")), "the clone was reused, not made again");

    const github = fileGitHub(paths.github);
    await github.create({ branch: "main", base: "main", title: "t", body: "b" });
    const sonar = await startFakeSonar(
      keylessSonarRoutes({ github: paths.github, remote: paths.remote, now: () => "2026-12-19T03:00:00+0000" }),
    );
    try {
      const client = createSonarClient(sonarConfig({ SONAR_HOST: sonar.url }));
      assert.deepEqual(await client.pullRequests(), [
        {
          key: "1",
          branch: "main",
          base: "main",
          qualityGateStatus: "OK",
          analysisDate: "2026-12-19T03:00:00+0000",
          commitSha: head,
        },
      ]);
      assert.equal((await client.qualityGate({ pullRequest: 1 })).status, "OK");
      assert.deepEqual(await client.newIssues({ pullRequest: 1 }), []);
      assert.deepEqual(await client.measures("key", ["coverage"], { pullRequest: 1 }), {});
      await assert.rejects(client.rule("typescript:S1854"), /404/);
    } finally {
      await sonar.close();
    }
  });

  it("makes the clone again when a kill cut `git clone` short", async () => {
    const source = join(dir, "source");
    await seedSource(source);
    const paths = keylessPaths(source, NIGHT);
    const request = { source, repo: paths.repo, remote: paths.remote };
    assert.equal(await isWholeClone(execCommand, paths.repo), false, "no folder, no clone");
    await ensureThrowawayClone(request);
    assert.equal(await isWholeClone(execCommand, paths.repo), true);

    // What a kill leaves after `git clone` wrote `.git` and before it fetched: a HEAD that names no commit.
    writeFileSync(join(paths.repo, ".git", "HEAD"), "ref: refs/heads/not-fetched-yet\n");
    writeFileSync(join(paths.repo, "left-by-the-kill.txt"), "half\n");
    assert.equal(await isWholeClone(execCommand, paths.repo), false);

    assert.deepEqual(await ensureThrowawayClone(request), { base: "main" });

    assert.equal(await isWholeClone(execCommand, paths.repo), true);
    assert.equal(existsSync(join(paths.repo, "left-by-the-kill.txt")), false, "the half-made clone was made again");
    assert.equal((await git(paths.repo, ["remote", "get-url", "origin"])).trim(), paths.remote);
  });
});
