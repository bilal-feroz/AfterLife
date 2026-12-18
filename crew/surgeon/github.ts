// Pull requests through the GitHub CLI. `find` looks before `create` acts, so a
// restarted Surgeon reuses the pull request it already opened.

import { execCommand, mustSucceed, type Exec } from "./exec.ts";
import { isObject } from "./support.ts";

export type PullRequestDraft = { branch: string; base: string; title: string; body: string };

export type PullRequests = {
  /** The number of a pull request from `branch`, open, closed or merged. */
  find(branch: string): Promise<number | undefined>;
  create(draft: PullRequestDraft): Promise<number>;
};

export type GhOptions = { cwd: string; bin?: string; exec?: Exec };

/** The first pull request number in `gh pr list --json number` output. */
export function parsePrList(stdout: string): number | undefined {
  const text = stdout.trim();
  const list: unknown = JSON.parse(text === "" ? "[]" : text);
  if (!Array.isArray(list)) {
    throw new TypeError(`gh pr list printed no list: ${text}`);
  }
  if (list.length === 0) {
    return undefined;
  }
  const first: unknown = list[0];
  if (!isObject(first) || typeof first.number !== "number") {
    throw new TypeError(`gh pr list printed no pull request number: ${text}`);
  }
  return first.number;
}

/** The number at the end of the URL `gh pr create` prints. */
export function parsePrUrl(stdout: string): number {
  const match = /\/pull\/(\d+)/.exec(stdout);
  if (match === null) {
    throw new TypeError(`gh pr create printed no pull request URL: ${stdout.trim()}`);
  }
  return Number(match[1]);
}

export function ghPullRequests(options: GhOptions): PullRequests {
  const exec = options.exec ?? execCommand;
  const bin = options.bin ?? "gh";
  const gh = (args: readonly string[], input?: string): Promise<string> =>
    mustSucceed(exec, bin, args, { cwd: options.cwd, input });
  return {
    find: async (branch) =>
      parsePrList(
        await gh(["pr", "list", "--head", branch, "--state", "all", "--json", "number", "--limit", "1"]),
      ),
    create: async (draft) =>
      parsePrUrl(
        await gh(
          ["pr", "create", "--head", draft.branch, "--base", draft.base, "--title", draft.title, "--body-file", "-"],
          draft.body,
        ),
      ),
  };
}
