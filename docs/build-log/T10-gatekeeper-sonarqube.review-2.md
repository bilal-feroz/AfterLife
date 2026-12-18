# T10 review, round 2: the Gatekeeper reviews its own pull request

Reviewer: Claude Code. Pull request #2 passed CI and SonarQube's quality gate, but SonarQube reported one new MAJOR code smell. Below are three things to do.

## 1. The finding, as the Gatekeeper reported it

I ran your own `renderFixPrompt` on live SonarQube Cloud data for pull request #2: `qualityGate`, `newIssues` and `rule`, with no edits. Its output is quoted between the lines below. Fix the regular expression it names in `plainText` (`crew/gatekeeper/sonar.ts:370`) so it can't backtrack (for example, a negated character class that can't overlap the rest of the pattern), and keep the behaviour and its tests.

---

# Gatekeeper round 1 of 3: pull request #2 (`gatekeeper`)

The Gatekeeper checked your pull request from `build/t10-gatekeeper`, and it cannot merge yet: SonarQube Cloud's quality gate passes, and the crash matrix is green. Fix every finding below in this worktree.

## Quality gate: OK

No condition of the quality gate fails.

## New issues (1)

| Rule | Severity | Where | Message |
| --- | --- | --- | --- |
| `typescript:S8786` | MAJOR | `crew/gatekeeper/sonar.ts:370` | Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking. |

### Why these rules matter

- `typescript:S8786`: Regular expressions should not cause non-linear backtracking (code smell, MAJOR). SonarQube sent no rationale for this rule. On this pull request it says: "Simplify this regular expression to reduce its runtime, as it has super-linear performance due to backtracking." Rule page: https://rules.sonarsource.com/typescript/RSPEC-8786/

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

---

## 2. Make new major issues block a merge

Today `gate` merges when the quality gate is OK and the matrix is green, even when SonarQube reports new issues. Make the Gatekeeper stricter than the default gate: a round is red if any new issue has severity `BLOCKER`, `CRITICAL` or `MAJOR` (or the matching high or medium impact, where SonarQube reports impacts), even when the gate passes. Minor and info issues don't block. List them in the merge comment or the PR note instead. Say this in `branch-protection.md` and the README section. Test it: a passing gate with a new MAJOR issue sends a fix prompt, and one with only a MINOR issue merges.

## 3. The fix prompt's first sentence contradicts itself

With the gate OK and the matrix green, the prompt above opens "it cannot merge yet: SonarQube Cloud's quality gate passes, and the crash matrix is green." Make the summary name what actually blocks: failing conditions, blocking new issues (count and highest severity), or red cells. Update the snapshot or the tests that cover it.
