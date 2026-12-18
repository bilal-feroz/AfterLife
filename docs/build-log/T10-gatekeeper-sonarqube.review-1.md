# T10 review, round 1: checked against the real SonarQube Cloud

Reviewer: Claude Code. `npm run typecheck` passes, and `npm test` passes all 381 tests. Then I pointed `createSonarClient` at the live project (`bilal-feroz_AfterLife` on https://sonarcloud.io, no token) and asked about pull request 1, which SonarQube has analysed:

```
gate main:     OK, conditions parsed correctly
gate PR1:      OK
PR1 issues:    0
PR1 analyses:  [{"revision":"28def606553a214e854c6bfb6e22e4614ea2df40", ...}]   <- wrong commit
rule S5332:    name "Clear-text protocols should not be used", rationale "" (empty)
measures:      {"bugs":"0","code_smells":"0","ncloc":"4448","vulnerabilities":"0"}
```

The fake server agrees with your parser, but the real API doesn't. Two bugs follow.

## 1. `analyses({ pullRequest })` returns the main branch's analyses

`api/project_analyses/search` ignores `pullRequest` on SonarQube Cloud. It returned `28def60`, the latest commit on `main`. Pull request 1's head is `fe4c4a6`. So `waitForAnalysis(pr, headSha)` will either never match (and report `NONE` after the timeout) or match the wrong commit.

Use `api/project_pull_requests/list?project=<key>` instead. It answers with each pull request's analysed head and its verdict:

```json
{"pullRequests":[{"key":"1","branch":"build/t09-surgeon","base":"main",
  "status":{"qualityGateStatus":"OK","bugs":0,"vulnerabilities":0,"codeSmells":0},
  "analysisDate":"2026-12-18T17:28:27+0000",
  "commit":{"sha":"fe4c4a647f8577cee1dda4e5b5d0f607c5000426", ...}}]}
```

`waitForAnalysis` is done when the entry for the pull request has `commit.sha === headSha`. Add that endpoint to the read-only list, make the fake server answer it the way the real one does (shape above), and drop or rename `analyses` so nothing relies on the wrong endpoint. Keep a test where the project has analyses of other commits and pull requests, so a wrong match would fail.

## 2. `rule(key)` gets no rationale from the real API

Anonymously, SonarQube Cloud's `api/rules/show` returns the rule's `name`, `severity`, `type` and `impacts`, but **no** `descriptionSections`, `htmlDesc` or `mdDesc`. `rule.rationale` is always `""`, so the fix prompt has nothing to explain the rule.

- Read `descriptionSections` (and `htmlDesc` as a fallback) when they're there, for example with a `SONAR_TOKEN`. Strip the HTML to plain text.
- When they're missing, the fix prompt must still say something useful: the rule's name, its type and severity, SonarQube's message for the issue, and the rule's public page, `https://rules.sonarsource.com/<language>/RSPEC-<number>/` (for `typescript:S5332`, that is `https://rules.sonarsource.com/typescript/RSPEC-5332/`).
- Make the fake server answer both ways, and test both.

## Everything else

Checked and kept: every call is a GET, there is no write call, the gate parsing matches the live response, issues filter by pull request, the round state survives a restart, and fixes go to the same Tirion session. Good work.
