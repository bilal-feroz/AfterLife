import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { MAX_ISSUES_IN_PROMPT } from "./fix-prompt.ts";
import { hasNote, noteComment, noteMarker, renderPassNote } from "./note.ts";
import type { SonarIssue } from "./sonar.ts";

const SHA = "fe4c4a647f8577cee1dda4e5b5d0f607c5000426";
const CI = "CI passed (test, SonarCloud Code Analysis)";

const PASSED = `Gatekeeper: pull request #101 passed in round 2, at commit ${SHA}. CI passed (test, SonarCloud Code Analysis), SonarQube Cloud's quality gate is OK, the crash matrix is green, and no new issue blocks the merge.`;

function issue(key: string, file: string, line: number | null, severity: string, impactSeverities: readonly string[] = []): SonarIssue {
  return {
    key,
    rule: "typescript:S1192",
    severity,
    impacts: impactSeverities.map((impact) => ({ softwareQuality: "MAINTAINABILITY", severity: impact })),
    file,
    line,
    message: `Issue ${key}.`,
  };
}

describe("pass note", () => {
  it("says the pull request passed, which CI checks passed, and that SonarQube reports no new issues", () => {
    assert.equal(renderPassNote({ pr: 101, round: 2, headSha: SHA, ci: CI, issues: [] }), `${PASSED}\n\nSonarQube reports no new issues.\n`);
  });

  it("lists the new issues that don't block the merge, sorted by file and line", () => {
    const issues = [issue("B", "shop/b.ts", 3, "MINOR"), issue("A", "shop/a.ts", null, "INFO", ["LOW"])];
    assert.equal(
      renderPassNote({ pr: 101, round: 2, headSha: SHA, ci: CI, issues }),
      [
        PASSED,
        "",
        "SonarQube reports 2 new issues that don't block the merge. Only an issue with severity `BLOCKER`, `CRITICAL` or `MAJOR`, or a `BLOCKER`, `HIGH` or `MEDIUM` impact blocks it; fix these in a later change.",
        "",
        "| Rule | Severity | Where | Message |",
        "| --- | --- | --- | --- |",
        "| `typescript:S1192` | LOW | `shop/a.ts` | Issue A. |",
        "| `typescript:S1192` | MINOR | `shop/b.ts:3` | Issue B. |",
        "",
      ].join("\n"),
    );
    const one = renderPassNote({ pr: 101, round: 2, headSha: SHA, ci: CI, issues: [issues[0]] });
    assert.match(one, /^SonarQube reports 1 new issue that doesn't block the merge\. /m);
  });

  it("lists at most MAX_ISSUES_IN_PROMPT issues and counts the rest", () => {
    const issues = Array.from({ length: MAX_ISSUES_IN_PROMPT + 3 }, (_, index) => issue(`K${index}`, "shop/a.ts", index + 1, "MINOR"));
    const text = renderPassNote({ pr: 7, round: 1, headSha: SHA, ci: CI, issues });
    assert.equal(text.split("\n").filter((line) => line.startsWith("| `typescript:S1192`")).length, MAX_ISSUES_IN_PROMPT);
    assert.match(text, /^And 3 more issues; SonarQube lists them all on the pull request\.$/m);
  });

  it("marks the comment with the commit, so a restart finds it", () => {
    const input = { pr: 101, round: 2, headSha: SHA, ci: CI, issues: [] };
    const comment = noteComment(input);
    assert.equal(comment, `<!-- afterlife-gatekeeper-note ${SHA} -->\n${renderPassNote(input)}`);
    assert.equal(noteMarker("abc"), "<!-- afterlife-gatekeeper-note abc -->");
    assert.equal(hasNote(["first", comment], SHA), true);
    assert.equal(hasNote([comment], "0123456789abcdef0123456789abcdef01234567"), false);
    assert.equal(hasNote([], SHA), false);
  });
});
