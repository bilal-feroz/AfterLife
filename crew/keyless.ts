// The crew's hands, keyless or live.
//
// Keyless (the default) builds stand-ins, so a keyless night never touches
// GitHub, SonarQube Cloud or the real checkout:
//
// - a throwaway clone of the repository under `.afterlife/night/<night>/repo`,
//   whose `origin` is a local bare remote, `.afterlife/night/<night>/remote.git`;
// - the fake Tirion (crew/surgeon/fake-tirion.ts), which applies a known patch;
// - a file-based fake GitHub for pull requests, `.afterlife/night/<night>/github.json`;
// - the fake SonarQube (crew/gatekeeper/fake-sonar.ts), which reports every
//   pull request analysed at the commit the bare remote holds for its branch,
//   with the quality gate OK and no new issues;
// - a stand-in CI (crew/gatekeeper/ci.ts, `standInCi`): `npm run typecheck`
//   and the operated job's own test files, run in the worktree and reported as
//   the check `test (local stand-in)`. Not the whole `npm test`: that holds the
//   pull-the-plug drill, which runs a keyless night, which would run it again.
//
// Live (AFTERLIFE_LIVE=1) uses the real Tirion profile, `gh` and SonarQube
// Cloud on the real checkout, with AFTERLIFE_MERGE defaulting to `human`, so
// the Gatekeeper labels its pull request ready-for-human instead of merging.

import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { NightMode } from "./clerk/facts.ts";
import { standInCi, type GateCi } from "./gatekeeper/ci.ts";
import { reply, sonarError, startFakeSonar, type FakeSonarRoute } from "./gatekeeper/fake-sonar.ts";
import { hasLabel, type GateGitHub, type PullRequestState, type PullRequestView } from "./gatekeeper/github.ts";
import { nightStateDir } from "./night.ts";
import { execCommand, mustSucceed, type Exec } from "./surgeon/exec.ts";
import { CREW_STATE_DIR, ensurePushed } from "./surgeon/git.ts";
import type { PullRequestDraft, PullRequests } from "./surgeon/github.ts";
import { isObject, nonEmpty, writeFileAtomic, type Env } from "./surgeon/support.ts";

/** The variable that turns the live crew on. */
export const LIVE_ENV = "AFTERLIFE_LIVE";

export type { NightMode } from "./clerk/facts.ts";

/** The fake Tirion the keyless crew runs instead of Tirion. */
export const FAKE_TIRION_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "surgeon", "fake-tirion.ts");

/** The fake Tirion's own settings: the only variables it is passed. */
export const FAKE_TIRION_SETTINGS: readonly string[] = ["FAKE_TIRION_FAIL_TIMES", "FAKE_TIRION_PATCH", "FAKE_TIRION_COST_MICROS"];

/** What the Surgeon and the Gatekeeper work with. */
export type Hands = {
  mode: NightMode;
  /** The repository they work in. */
  repo: string;
  /** Their settings: Tirion, git remote and base branch, merge mode. */
  env: Env;
  /** Pull requests; undefined means the GitHub CLI. */
  pullRequests?: PullRequests;
  /** What the Gatekeeper does on GitHub; undefined means the GitHub CLI. */
  github?: GateGitHub;
  /** The CI the Gatekeeper waits for; undefined means the checks on GitHub, through the GitHub CLI. */
  ci?: GateCi;
  /** Make SonarQube ready for the Gatekeeper; returns the settings to read it with, and how to stop it. */
  sonar(): Promise<{ env: Env; close(): Promise<void> }>;
};

export type KeylessPaths = {
  dir: string;
  repo: string;
  remote: string;
  github: string;
  tirionHome: string;
};

/** `AFTERLIFE_LIVE`: unset, `0` or `false` is keyless; `1` or `true` is live; anything else throws. */
export function modeOf(env: Env): NightMode {
  const value = nonEmpty(env[LIVE_ENV])?.toLowerCase();
  if (value === undefined || value === "0" || value === "false") {
    return "keyless";
  }
  if (value === "1" || value === "true") {
    return "live";
  }
  throw new RangeError(`${LIVE_ENV} must be 1 or 0, got ${env[LIVE_ENV]}`);
}

/** Where a keyless night keeps its clone, its bare remote, its fake GitHub and the fake Tirion's sessions. */
export function keylessPaths(root: string, night: string): KeylessPaths {
  const dir = nightStateDir(root, night);
  return {
    dir,
    repo: join(dir, "repo"),
    remote: join(dir, "remote.git"),
    github: join(dir, "github.json"),
    tirionHome: join(dir, "tirion-home"),
  };
}

/** The repository the Surgeon works in: the keyless night's clone, or the real checkout when live. */
export function handsRepo(mode: NightMode, root: string, night: string): string {
  return mode === "live" ? root : keylessPaths(root, night).repo;
}

/** Where the Gatekeeper keeps its records for the repository it works in. */
export function gateRecordsDir(repo: string): string {
  return join(repo, CREW_STATE_DIR, "gate");
}

// ---------------------------------------------------------------------------
// A throwaway clone with a local bare remote

export type CloneRequest = { source: string; repo: string; remote: string; exec?: Exec };

function git(exec: Exec, cwd: string, args: readonly string[]): Promise<string> {
  return mustSucceed(exec, "git", args, { cwd });
}

/**
 * Whether `repo` is a whole clone: it has a `.git` and its HEAD names a commit.
 * `git clone` writes `.git` before it fetches anything, so a clone killed
 * halfway has a `.git` whose HEAD names no commit yet.
 */
export async function isWholeClone(exec: Exec, repo: string): Promise<boolean> {
  // Without a `.git` of its own, git would answer for the repository around the folder.
  if (!existsSync(join(repo, ".git"))) {
    return false;
  }
  const head = await exec("git", ["rev-parse", "--verify", "--quiet", "HEAD"], { cwd: repo });
  return head.code === 0;
}

/**
 * Make the clone of `source` at `repo`, with `remote` (a bare repository) as
 * its `origin`, and push the clone's branch there. Each part looks before it
 * acts, so a night killed halfway reuses what it made, and makes again a clone
 * the kill cut short. Returns the branch.
 */
export async function ensureThrowawayClone(request: CloneRequest): Promise<{ base: string }> {
  const exec = request.exec ?? execCommand;
  if (!existsSync(join(request.remote, "HEAD"))) {
    mkdirSync(request.remote, { recursive: true });
    await git(exec, request.remote, ["init", "--quiet", "--bare"]);
  }
  if (!(await isWholeClone(exec, request.repo))) {
    // A clone killed halfway left a partial folder, or a `.git` whose HEAD names no commit yet.
    rmSync(request.repo, { recursive: true, force: true, maxRetries: 5 });
    mkdirSync(dirname(request.repo), { recursive: true });
    await git(exec, dirname(request.repo), ["clone", "--quiet", request.source, request.repo]);
  }
  await git(exec, request.repo, ["remote", "set-url", "origin", request.remote]);
  await git(exec, request.repo, ["config", "commit.gpgsign", "false"]);
  const base = (await git(exec, request.repo, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  await ensurePushed(exec, request.repo, "origin", base);
  return { base };
}

/** The commit `remote` holds for `branch`, or null when it has none. */
export async function remoteHead(exec: Exec, remote: string, branch: string): Promise<string | null> {
  const result = await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: remote });
  return result.code === 0 && result.stdout.trim() !== "" ? result.stdout.trim() : null;
}

// ---------------------------------------------------------------------------
// A file-based fake GitHub

export type FakePullRequest = {
  number: number;
  branch: string;
  base: string;
  title: string;
  body: string;
  state: PullRequestState;
  labels: string[];
  comments: string[];
  /** Set once merged: the head it was merged at, and the squash commit's body. */
  merged?: { headSha: string; body: string };
};

/** The pull requests in the fake GitHub's file; none when the file is missing. */
export function readPullRequests(path: string): FakePullRequest[] {
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if (isObject(error) && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
  if (!isObject(json) || !Array.isArray(json.pullRequests)) {
    throw new TypeError(`${path} holds no pull requests`);
  }
  return json.pullRequests as FakePullRequest[];
}

function savePullRequests(path: string, pulls: readonly FakePullRequest[]): void {
  writeFileAtomic(path, `${JSON.stringify({ pullRequests: pulls }, null, 2)}\n`);
}

function viewOf(pull: FakePullRequest): PullRequestView {
  return { state: pull.state, labels: [...pull.labels], comments: [...pull.comments] };
}

/**
 * GitHub kept in a JSON file: pull requests for the Surgeon (find, create) and
 * for the Gatekeeper (view, merge, comment, label). Numbers start at 1.
 */
export function fileGitHub(path: string): PullRequests & GateGitHub {
  const change = (pr: number, edit: (pull: FakePullRequest) => void): void => {
    const pulls = readPullRequests(path);
    const pull = pulls.find((candidate) => candidate.number === pr);
    if (pull === undefined) {
      throw new Error(`the fake GitHub has no pull request #${pr}`);
    }
    edit(pull);
    savePullRequests(path, pulls);
  };
  return {
    find: async (branch) => readPullRequests(path).find((pull) => pull.branch === branch)?.number,
    create: async (draft: PullRequestDraft) => {
      const pulls = readPullRequests(path);
      const number = pulls.reduce((highest, pull) => Math.max(highest, pull.number), 0) + 1;
      pulls.push({ number, ...draft, state: "OPEN", labels: [], comments: [] });
      savePullRequests(path, pulls);
      return number;
    },
    view: async (pr) => {
      const pull = readPullRequests(path).find((candidate) => candidate.number === pr);
      if (pull === undefined) {
        throw new Error(`the fake GitHub has no pull request #${pr}`);
      }
      return viewOf(pull);
    },
    merge: async (pr, headSha, body) => {
      change(pr, (pull) => {
        if (pull.state !== "OPEN") {
          throw new Error(`pull request #${pr} is ${pull.state}`);
        }
        pull.state = "MERGED";
        pull.merged = { headSha, body };
      });
    },
    comment: async (pr, body) => {
      change(pr, (pull) => {
        pull.comments.push(body);
      });
    },
    addLabel: async (pr, label) => {
      change(pr, (pull) => {
        if (!hasLabel(pull.labels, label)) {
          pull.labels.push(label);
        }
      });
    },
  };
}

// ---------------------------------------------------------------------------
// A fake SonarQube that passes what the bare remote holds

export type KeylessSonarOptions = {
  /** The fake GitHub's file: its pull requests are the ones SonarQube lists. */
  github: string;
  /** The bare remote: each pull request is listed as analysed at the commit it holds for the branch. */
  remote: string;
  exec?: Exec;
  now?: () => string;
};

/** The SonarQube Cloud endpoints the Gatekeeper reads, answered for a keyless night: gate OK, no new issues. */
export function keylessSonarRoutes(options: KeylessSonarOptions): Record<string, FakeSonarRoute> {
  const exec = options.exec ?? execCommand;
  const now = options.now ?? (() => new Date().toISOString());
  return {
    "api/project_pull_requests/list": async () => {
      const listed: Record<string, unknown>[] = [];
      for (const pull of readPullRequests(options.github)) {
        listed.push({
          key: String(pull.number),
          branch: pull.branch,
          base: pull.base,
          status: { qualityGateStatus: "OK", bugs: 0, vulnerabilities: 0, codeSmells: 0 },
          analysisDate: now(),
          commit: { sha: await remoteHead(exec, options.remote, pull.branch) },
        });
      }
      return reply({ pullRequests: listed });
    },
    "api/qualitygates/project_status": () => reply({ projectStatus: { status: "OK", conditions: [] } }),
    "api/issues/search": () => reply({ paging: { pageIndex: 1, pageSize: 100, total: 0 }, issues: [], components: [] }),
    "api/measures/component": (query) => reply({ component: { key: query.component ?? "", measures: [] } }),
    "api/rules/show": (query) => sonarError(404, `The keyless SonarQube knows no rule ${query.key ?? ""}`),
  };
}

// ---------------------------------------------------------------------------
// The hands

/**
 * The Surgeon's and the Gatekeeper's settings for a keyless night: the fake
 * Tirion, the bare remote, no tokens. The fake Tirion costs nothing unless
 * FAKE_TIRION_COST_MICROS says otherwise, so the bill shows no invented money.
 */
export function keylessEnv(env: Env, paths: KeylessPaths, base: string): Env {
  return {
    ...env,
    TIRION_BIN: FAKE_TIRION_SCRIPT,
    TIRION_HOME: paths.tirionHome,
    TIRION_PASS_ENV: FAKE_TIRION_SETTINGS.join(","),
    FAKE_TIRION_COST_MICROS: nonEmpty(env.FAKE_TIRION_COST_MICROS) ?? "0",
    AFTERLIFE_GIT_REMOTE: "origin",
    AFTERLIFE_BASE_BRANCH: base,
    AFTERLIFE_MERGE: nonEmpty(env.AFTERLIFE_MERGE) ?? "auto",
    // Nothing secret goes to a stand-in.
    SONAR_TOKEN: undefined,
    SONAR_HOST: undefined,
  };
}

/** The keyless night's hands, making its clone and bare remote first if they are not there yet. */
export async function keylessHands(root: string, env: Env, night: string, exec?: Exec): Promise<Hands> {
  const paths = keylessPaths(root, night);
  const { base } = await ensureThrowawayClone({ source: root, repo: paths.repo, remote: paths.remote, exec });
  const github = fileGitHub(paths.github);
  const handsEnv = keylessEnv(env, paths, base);
  return {
    mode: "keyless",
    repo: paths.repo,
    env: handsEnv,
    pullRequests: github,
    github,
    // Run with the crew's own environment: the stand-in's commands need nothing the hands add.
    ci: standInCi({ env }),
    sonar: async () => {
      const fake = await startFakeSonar(keylessSonarRoutes({ github: paths.github, remote: paths.remote, exec }));
      return { env: { ...handsEnv, SONAR_HOST: fake.url }, close: () => fake.close() };
    },
  };
}

/** The live night's hands: the real checkout, Tirion, `gh` and SonarQube Cloud; a person merges unless told otherwise. */
export function liveHands(root: string, env: Env): Hands {
  const liveEnv: Env = { ...env, AFTERLIFE_MERGE: nonEmpty(env.AFTERLIFE_MERGE) ?? "human" };
  return {
    mode: "live",
    repo: root,
    env: liveEnv,
    sonar: async () => ({ env: liveEnv, close: async () => {} }),
  };
}

/** The hands for `mode`. */
export function handsFor(mode: NightMode, root: string, env: Env, night: string, exec?: Exec): Promise<Hands> {
  return mode === "live" ? Promise.resolve(liveHands(root, env)) : keylessHands(root, env, night, exec);
}
