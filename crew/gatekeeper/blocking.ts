// Which new SonarQube issues block a merge. The Gatekeeper is stricter than
// the quality gate: a new issue with severity BLOCKER, CRITICAL or MAJOR, or
// with a BLOCKER, HIGH or MEDIUM impact, keeps the pull request from merging
// even when the gate passes. MINOR, INFO and LOW issues don't block; the
// Gatekeeper lists them in its note on the merge instead.

import { compareText, type SonarIssue } from "./sonar.ts";

/** How serious each severity is. Legacy severities and impact severities share one scale. */
const SEVERITY_RANKS: ReadonlyMap<string, number> = new Map([
  ["INFO", 1],
  ["LOW", 2],
  ["MINOR", 2],
  ["MAJOR", 3],
  ["MEDIUM", 3],
  ["CRITICAL", 4],
  ["HIGH", 4],
  ["BLOCKER", 5],
]);

/** The rank from which an issue blocks a merge: MAJOR, or a MEDIUM impact. */
export const BLOCKING_RANK = 3;

/** What makes an issue block, in words, for the fix prompt and the note. */
export const BLOCKING_DESCRIPTION =
  "severity `BLOCKER`, `CRITICAL` or `MAJOR`, or a `BLOCKER`, `HIGH` or `MEDIUM` impact";

/** 0 for a severity SonarQube does not define. */
export function severityRank(severity: string): number {
  return SEVERITY_RANKS.get(severity.trim().toUpperCase()) ?? 0;
}

/** The more serious of two severities; on a tie (such as `CRITICAL` and `HIGH`), the first by name. */
export function moreSevere(a: string, b: string): string {
  const difference = severityRank(a) - severityRank(b);
  if (difference !== 0) {
    return difference > 0 ? a : b;
  }
  return compareText(a, b) <= 0 ? a : b;
}

/** The issue's most serious severity: its own, or one of its impacts'. */
export function effectiveSeverity(issue: SonarIssue): string {
  return issue.impacts.reduce((worst, impact) => moreSevere(worst, impact.severity), issue.severity);
}

export function isBlocking(issue: SonarIssue): boolean {
  return severityRank(effectiveSeverity(issue)) >= BLOCKING_RANK;
}

export function blockingIssues(issues: readonly SonarIssue[]): SonarIssue[] {
  return issues.filter((issue) => isBlocking(issue));
}

/**
 * The most serious effective severity among `issues`; `undefined` when there
 * are none. The first issue's severity is the starting value, so an empty list
 * returns before anything is reduced.
 */
export function highestSeverity(issues: readonly SonarIssue[]): string | undefined {
  if (issues.length === 0) {
    return undefined;
  }
  const [first, ...rest] = issues.map((issue) => effectiveSeverity(issue));
  return rest.reduce((worst, severity) => moreSevere(worst, severity), first);
}
