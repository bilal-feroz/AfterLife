// What the Gatekeeper does on GitHub, through the GitHub CLI: read a pull
// request's state, squash-merge it, or label it for a human. The Gatekeeper
// looks with `view` before it merges or labels, so a restart never acts twice.

import { execCommand, mustSucceed, type Exec } from "../surgeon/exec.ts";
import { isObject } from "../surgeon/support.ts";

/** The label a green pull request gets when `AFTERLIFE_MERGE=human`. */
export const READY_LABEL = "ready-for-human";
export const READY_LABEL_COLOR = "0e8a16";
export const READY_LABEL_DESCRIPTION = "Quality gate OK and crash matrix green; a person merges it";

export type PullRequestState = "OPEN" | "CLOSED" | "MERGED";

export type PullRequestView = { state: PullRequestState; labels: string[] };

export type GateGitHub = {
  view(pr: number): Promise<PullRequestView>;
  /** Squash-merge, only if the pull request's head is still `headSha` (`--match-head-commit`). */
  merge(pr: number, headSha: string): Promise<void>;
  /** Add the label, creating it in the repository first if it is missing. */
  addLabel(pr: number, label: string): Promise<void>;
};

export type GhGateOptions = { cwd: string; bin?: string; exec?: Exec };

function isPullRequestState(value: unknown): value is PullRequestState {
  return value === "OPEN" || value === "CLOSED" || value === "MERGED";
}

/** The names in a list of `{ name }` objects, as `gh` prints labels. */
export function labelNames(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isObject).flatMap((label) => (typeof label.name === "string" ? [label.name] : []));
}

/** GitHub label names ignore case. */
export function hasLabel(labels: readonly string[], label: string): boolean {
  return labels.some((name) => name.toLowerCase() === label.toLowerCase());
}

function parseJsonText(stdout: string, what: string): unknown {
  const text = stdout.trim();
  try {
    return JSON.parse(text === "" ? "null" : text);
  } catch {
    throw new TypeError(`${what} printed no JSON: ${text}`);
  }
}

/** `gh pr view --json state,labels` output. */
export function parsePrView(stdout: string): PullRequestView {
  const json = parseJsonText(stdout, "gh pr view");
  if (!isObject(json) || !isPullRequestState(json.state)) {
    throw new TypeError(`gh pr view printed no pull request state: ${stdout.trim()}`);
  }
  return { state: json.state, labels: labelNames(json.labels) };
}

export function ghGate(options: GhGateOptions): GateGitHub {
  const exec = options.exec ?? execCommand;
  const bin = options.bin ?? "gh";
  const gh = (args: readonly string[]): Promise<string> => mustSucceed(exec, bin, args, { cwd: options.cwd });
  return {
    view: async (pr) => parsePrView(await gh(["pr", "view", String(pr), "--json", "state,labels"])),
    merge: async (pr, headSha) => {
      await gh(["pr", "merge", String(pr), "--squash", "--match-head-commit", headSha]);
    },
    addLabel: async (pr, label) => {
      const known = labelNames(parseJsonText(await gh(["label", "list", "--json", "name", "--limit", "1000"]), "gh label list"));
      if (!hasLabel(known, label)) {
        await gh(["label", "create", label, "--color", READY_LABEL_COLOR, "--description", READY_LABEL_DESCRIPTION]);
      }
      await gh(["pr", "edit", String(pr), "--add-label", label]);
    },
  };
}
