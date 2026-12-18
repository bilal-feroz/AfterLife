# T11 review, round 2: the Gatekeeper said red on pull request #7

Reviewer: Claude Code. CI passed on pull request #7, but SonarQube Cloud's quality gate failed. The Gatekeeper's own checks (`waitForAnalysis`, `qualityGate`, `newIssues`, `blockingIssues`) on the head commit returned:

```
quality gate: ERROR | new issues: 2 | blocking: 2 BLOCKER
verdict: RED, do not merge
```

The fix prompt below was written by `renderFixPrompt` from that live data, with no edits. For the test with no assertion, assert what the test is about, and do not add an empty assertion. For the sort, use a compare function built on `localeCompare`, or sort by a key whose order you state.

---

# Gatekeeper round 1 of 3: pull request #7 (`night`)

The Gatekeeper checked your pull request from `build/t11-night`, and it cannot merge yet: 1 failing quality gate condition and 2 blocking new issues (highest severity BLOCKER). Fix every finding below in this worktree.

## Quality gate: ERROR

| Condition | Actual | Required |
| --- | --- | --- |
| `new_reliability_rating` | 4 | at most 1 |

## New issues (2)

Blocking: 2 of 2. An issue blocks the merge when it has severity `BLOCKER`, `CRITICAL` or `MAJOR`, or a `BLOCKER`, `HIGH` or `MEDIUM` impact; the others don't, but fix them too if the change is small.

| Rule | Severity | Where | Message |
| --- | --- | --- | --- |
| `typescript:S2699` | BLOCKER | `crew/scheduler.test.ts:309` | Add at least one assertion to this test case. |
| `typescript:S2871` | CRITICAL | `crew/scheduler.ts:150` | Provide a compare function that depends on "String.localeCompare", to reliably sort elements alphabetically. |

### Why these rules matter

- `typescript:S2699`: Tests should include assertions (code smell, BLOCKER). SonarQube sent no rationale for this rule. On this pull request it says: "Add at least one assertion to this test case." Rule page: https://rules.sonarsource.com/typescript/RSPEC-2699/
- `typescript:S2871`: "Array.prototype.sort()" and "Array.prototype.toSorted()" should use a compare function (bug, CRITICAL). SonarQube sent no rationale for this rule. On this pull request it says: "Provide a compare function that depends on "String.localeCompare", to reliably sort elements alphabetically." Rule page: https://rules.sonarsource.com/typescript/RSPEC-2871/

## Crash matrix

Every cell of the crash matrix is green.

## How to work

- Follow `AGENTS.md`. Keep to the files your surgery's task file named, and the tests next to them.
- Your shell tool is turned off: you cannot run commands, so read and edit files only.
- Fix the code. Do not mark any SonarQube issue as a false positive or as won't fix, do not change the quality gate, and do not change `.sonarcloud.properties` or what SonarQube analyses.
- Do not commit or push. The Gatekeeper commits your changes, pushes them, and checks the quality gate and the crash matrix again (round 2 of 3).

## Before you finish

You cannot run `npm test` or the crash matrix yourself. The Gatekeeper runs both, and SonarQube analyses the push:

```sh
npm test
node chaos/matrix-cli.ts
```

Read your change against every finding above, and update the tests next to the files you changed.
