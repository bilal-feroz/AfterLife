// The Gatekeeper's note on a pull request it passed: every CI check on its head
// commit passed, SonarQube Cloud's quality gate is OK, the crash matrix is green
// and no new issue blocks the merge. The note names the checks, and lists the new issues that don't block it (MINOR, INFO, LOW), so they
// stay on record. It is the squash commit's body when the Gatekeeper merges,
// and a comment on the pull request when a person merges
// (`AFTERLIFE_MERGE=human`). The comment carries a marker naming the commit,
// so a restarted crew finds it instead of commenting twice.

import { BLOCKING_DESCRIPTION } from "./blocking.ts";
import { issueRow, MAX_ISSUES_IN_PROMPT, plural } from "./fix-prompt.ts";
import { byFileAndLine, type SonarIssue } from "./sonar.ts";

export type PassNoteInput = {
  pr: number;
  round: number;
  headSha: string;
  /** What CI said about that commit, such as `CI passed (test, SonarCloud Code Analysis)`. */
  ci: string;
  /** The round's new issues; none of them blocks, or the round would not have passed. */
  issues: readonly SonarIssue[];
};

/** The hidden line that marks the Gatekeeper's comment for one commit. */
export function noteMarker(headSha: string): string {
  return `<!-- afterlife-gatekeeper-note ${headSha} -->`;
}

/** Whether one of these comment bodies is the Gatekeeper's note for `headSha`. */
export function hasNote(comments: readonly string[], headSha: string): boolean {
  const marker = noteMarker(headSha);
  return comments.some((body) => body.includes(marker));
}

function issueLines(issues: readonly SonarIssue[]): string[] {
  if (issues.length === 0) {
    return ["SonarQube reports no new issues."];
  }
  const sorted = [...issues].sort(byFileAndLine);
  const shown = sorted.slice(0, MAX_ISSUES_IN_PROMPT);
  const hidden = sorted.length - shown.length;
  const more = hidden > 0 ? ["", `And ${plural(hidden, "more issue", "more issues")}; SonarQube lists them all on the pull request.`] : [];
  const count = plural(sorted.length, "new issue that doesn't", "new issues that don't");
  return [
    `SonarQube reports ${count} block the merge. Only an issue with ${BLOCKING_DESCRIPTION} blocks it; fix these in a later change.`,
    "",
    "| Rule | Severity | Where | Message |",
    "| --- | --- | --- | --- |",
    ...shown.map(issueRow),
    ...more,
  ];
}

/** The note's Markdown. Deterministic: the issues are sorted by file and line. */
export function renderPassNote(input: PassNoteInput): string {
  return [
    `Gatekeeper: pull request #${input.pr} passed in round ${input.round}, at commit ${input.headSha}. ${input.ci}, SonarQube Cloud's quality gate is OK, the crash matrix is green, and no new issue blocks the merge.`,
    "",
    ...issueLines(input.issues),
    "",
  ].join("\n");
}

/** The note as a pull request comment: the marker, then the note. */
export function noteComment(input: PassNoteInput): string {
  return `${noteMarker(input.headSha)}\n${renderPassNote(input)}`;
}
