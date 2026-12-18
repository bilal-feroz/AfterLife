# T10: The Gatekeeper: nothing merges until SonarQube passes it

## Goal

Make SonarQube Cloud the merge authority, and turn its findings into Tirion's next instructions.

## Build

1. `crew/gatekeeper/sonar.ts`: a read-only client for the SonarQube Cloud Web API (`SONAR_HOST`, default `https://sonarcloud.io`; `SONAR_PROJECT_KEY`; optional `SONAR_TOKEN` for private projects):
   - `qualityGate({ pullRequest | branch })` → `api/qualitygates/project_status`, returning `{ status: "OK" | "ERROR" | "NONE", conditions[] }`;
   - `newIssues({ pullRequest })` → `api/issues/search` filtered to the pull request and new code, returning rule, severity, file, line, message;
   - `rule(key)` → `api/rules/show`, for the rule's rationale;
   - `measures(component, metrics)` → `api/measures/component` (coverage, new_violations, reliability, security ratings).
   The client never calls any endpoint that changes state. There is no function to mark an issue as a false positive or to change the gate.
2. `crew/gatekeeper/wait.ts`: `waitForAnalysis(pr, headSha)` polls until SonarQube reports an analysis of the PR's latest commit (or times out and reports `NONE`), with backoff.
3. `crew/gatekeeper/gate.ts`: `gate({ night, pr, sessionId, job })`:
   1. wait for the analysis,
   2. read the gate and re-run the crash matrix for the job on the PR branch,
   3. if both are green: merge with `gh pr merge --squash`, unless `AFTERLIFE_MERGE=human`, in which case label the PR `ready-for-human`,
   4. if not: build a fix prompt from the failing conditions, new issues (rule, `file:line`, message, rule rationale) and red matrix cells, send it to the **same** Tirion session through the Surgeon's profile, push, and go round again,
   5. stop after three rounds and report the PR as needing a human.
   Each round is recorded under `.afterlife/gate/<night>-<pr>.json` so a restarted crew continues at the right round.
4. `crew/gatekeeper/branch-protection.md`: how `main` is protected (required SonarQube check), for the README.

## Tests

With a fake Sonar server: gate OK merges; ERROR sends a fix prompt and re-checks; three failures stop; a restart resumes at round two; the client exposes no write calls.

## Done when

`npm test` passes.
