// Wait for SonarQube Cloud to analyse a pull request's latest commit.
//
// SonarQube keeps a pull request's previous analysis until the new one lands,
// so a quality gate read too early judges old code. `waitForAnalysis` polls
// `api/project_pull_requests/list`, with backoff, until the entry for this
// pull request names the head commit, or reports `NONE` when the time runs out.
// Only the entry whose key is the pull request's number counts: another pull
// request analysed at the same commit says nothing about this one. (The
// analyses search ignores `pullRequest` on SonarQube Cloud and answers with
// the main branch's analyses, so it cannot tell.)

import { setTimeout as sleepFor } from "node:timers/promises";
import { connectRetryPolicyFromEnv } from "../../services/kit/connect-retry.ts";
import { logLine } from "../../services/kit/http.ts";
import { positiveInteger, type Env } from "../surgeon/support.ts";
import { createSonarClient, sonarConfig, type SonarClient, type SonarPullRequest } from "./sonar.ts";

export const DEFAULT_WAIT_TIMEOUT_SECONDS = 1200;
export const DEFAULT_POLL_SECONDS = 5;
export const DEFAULT_MAX_POLL_SECONDS = 60;

export type WaitSettings = { timeoutMs: number; initialDelayMs: number; maxDelayMs: number };

export type AnalysisWait =
  | { status: "ANALYSED"; pullRequest: SonarPullRequest; polls: number }
  | { status: "NONE"; polls: number; reason: string };

/** One look at SonarQube: the pull request's entry when it was analysed at the head commit, else why not. */
export type AnalysisLookup = { found: SonarPullRequest | undefined; reason: string };

export type WaitOptions = {
  sonar?: Pick<SonarClient, "pullRequests">;
  env?: Env;
  /** Default: from `env` (see `waitSettings`). */
  settings?: WaitSettings;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (event: string, detail?: Record<string, unknown>) => void;
};

/** `SONAR_WAIT_TIMEOUT_SECONDS` (default 1200), `SONAR_POLL_SECONDS` (first pause, default 5) and `SONAR_MAX_POLL_SECONDS` (default 60). */
export function waitSettings(env: Env): WaitSettings {
  return {
    timeoutMs: positiveInteger(env, "SONAR_WAIT_TIMEOUT_SECONDS", DEFAULT_WAIT_TIMEOUT_SECONDS) * 1000,
    initialDelayMs: positiveInteger(env, "SONAR_POLL_SECONDS", DEFAULT_POLL_SECONDS) * 1000,
    maxDelayMs: positiveInteger(env, "SONAR_MAX_POLL_SECONDS", DEFAULT_MAX_POLL_SECONDS) * 1000,
  };
}

/** The pause after `delay`: twice as long, up to `maxDelayMs`. */
export function nextDelay(delay: number, maxDelayMs: number): number {
  return Math.min(delay * 2, maxDelayMs);
}

/** Whether the commit SonarQube analysed is `sha`. */
export function sameCommit(analysed: string | null, sha: string): boolean {
  return analysed !== null && analysed.trim().toLowerCase() === sha.trim().toLowerCase();
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Find pull request `pr` in SonarQube's list, and check that it was analysed at `headSha`. */
export function analysisOf(listed: readonly SonarPullRequest[], pr: number | string, headSha: string): AnalysisLookup {
  const key = String(pr).trim();
  const entry = listed.find((candidate) => candidate.key.trim() === key);
  if (entry === undefined) {
    return { found: undefined, reason: `SonarQube lists no analysis of pull request #${key} yet` };
  }
  if (!sameCommit(entry.commitSha, headSha)) {
    const analysed = entry.commitSha ?? "an unknown commit";
    return { found: undefined, reason: `pull request #${key} was last analysed at ${analysed}, not ${headSha}` };
  }
  return { found: entry, reason: "" };
}

async function pollOnce(sonar: Pick<SonarClient, "pullRequests">, pr: number | string, headSha: string): Promise<AnalysisLookup> {
  try {
    return analysisOf(await sonar.pullRequests(), pr, headSha);
  } catch (error) {
    // SonarQube being briefly down, or answering an error: keep polling until the deadline.
    return { found: undefined, reason: errorText(error) };
  }
}

/** Poll until SonarQube reports an analysis of `headSha` on pull request `pr`, or the time runs out (`NONE`). */
export async function waitForAnalysis(pr: number | string, headSha: string, options: WaitOptions = {}): Promise<AnalysisWait> {
  const env = options.env ?? process.env;
  const settings = options.settings ?? waitSettings(env);
  const sonar = options.sonar ?? createSonarClient(sonarConfig(env), { connectRetry: connectRetryPolicyFromEnv(env, logLine) });
  const sleep = options.sleep ?? ((ms: number) => sleepFor(ms));
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const deadline = now() + settings.timeoutMs;
  let delay = settings.initialDelayMs;
  let polls = 1;
  let poll = await pollOnce(sonar, pr, headSha);
  while (poll.found === undefined && now() < deadline) {
    const pause = Math.max(0, Math.min(delay, deadline - now()));
    log("analysis-pending", { poll: polls, headSha, reason: poll.reason, nextPollMs: pause });
    await sleep(pause);
    delay = nextDelay(delay, settings.maxDelayMs);
    polls += 1;
    poll = await pollOnce(sonar, pr, headSha);
  }
  if (poll.found === undefined) {
    const reason = `SonarQube reported no analysis of ${headSha} within ${settings.timeoutMs / 1000} s (${poll.reason})`;
    log("analysis-missing", { polls, headSha, reason });
    return { status: "NONE", polls, reason };
  }
  log("analysis-found", { polls, headSha, analysisDate: poll.found.analysisDate });
  return { status: "ANALYSED", pullRequest: poll.found, polls };
}
