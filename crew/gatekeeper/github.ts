// What the Gatekeeper does on GitHub, through the GitHub CLI: read a pull
// request's state, labels and comments, squash-merge it with a note as the
// commit body, or comment on it and label it for a human. The Gatekeeper looks
// with `view` before it merges, comments or labels, so a restart never acts twice.

import { execCommand, mustSucceed, type Exec } from "../surgeon/exec.ts";
import { isObject } from "../surgeon/support.ts";

/** The label a green pull request gets when `AFTERLIFE_MERGE=human`. */
export const READY_LABEL = "ready-for-human";
export const READY_LABEL_COLOR = "0e8a16";
export const READY_LABEL_DESCRIPTION = "CI passed, quality gate OK, crash matrix green, no blocking issues; a person merges it";

export type PullRequestState = "OPEN" | "CLOSED" | "MERGED";

export type PullRequestView = {
  state: PullRequestState;
  labels: string[];
  /** The bodies of the pull request's comments. */
  comments: string[];
};

export type GateGitHub = {
  view(pr: number): Promise<PullRequestView>;
  /** Squash-merge with `body` as the commit body, only if the pull request's head is still `headSha` (`--match-head-commit`). */
  merge(pr: number, headSha: string, body: string): Promise<void>;
  comment(pr: number, body: string): Promise<void>;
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

/** The bodies in a list of `{ body }` objects, as `gh` prints comments. */
export function commentBodies(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter(isObject).flatMap((comment) => (typeof comment.body === "string" ? [comment.body] : []));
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

/** `gh pr view --json state,labels,comments` output. */
export function parsePrView(stdout: string): PullRequestView {
  const json = parseJsonText(stdout, "gh pr view");
  if (!isObject(json) || !isPullRequestState(json.state)) {
    throw new TypeError(`gh pr view printed no pull request state: ${stdout.trim()}`);
  }
  return { state: json.state, labels: labelNames(json.labels), comments: commentBodies(json.comments) };
}

export function ghGate(options: GhGateOptions): GateGitHub {
  const exec = options.exec ?? execCommand;
  const bin = options.bin ?? "gh";
  const gh = (args: readonly string[], input?: string): Promise<string> =>
    mustSucceed(exec, bin, args, { cwd: options.cwd, input });
  return {
    view: async (pr) => parsePrView(await gh(["pr", "view", String(pr), "--json", "state,labels,comments"])),
    merge: async (pr, headSha, body) => {
      await gh(["pr", "merge", String(pr), "--squash", "--match-head-commit", headSha, "--body-file", "-"], body);
    },
    comment: async (pr, body) => {
      await gh(["pr", "comment", String(pr), "--body-file", "-"], body);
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
