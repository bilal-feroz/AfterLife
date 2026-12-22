# How to protect `main`

SonarQube Cloud is the merge authority. The Gatekeeper enforces that in code for every merge the crew makes. The rule below makes GitHub enforce it too, for the crew and for people alike. It has no effect until it is applied: see [Setting it up with `gh`](#setting-it-up-with-gh).

## The rule for `main`

| Setting | Value | Why |
| --- | --- | --- |
| Require a pull request before merging | on | Every change goes through a pull request that SonarQube analyses |
| Required status checks | the SonarQube Cloud check, and `test` from `.github/workflows/ci.yml` | The quality gate and `npm test` must both pass on the pull request's head |
| Require branches to be up to date before merging | on | The checks judge the code that actually lands |
| Require linear history | on | The Gatekeeper squash-merges (`gh pr merge --squash`) |
| Do not allow bypassing the above settings | on | Admins can't merge around the gate either |
| Allow force pushes, allow deletions | off | History on `main` can't be rewritten |

SonarQube Cloud posts its check on every pull request. It is called "SonarCloud Code Analysis", but the name may change after the SonarQube Cloud rebrand, so check the exact name on a pull request first with `gh pr checks <number>`.

No approving review is required. The Gatekeeper is the reviewer that decides a merge, and with `AFTERLIFE_MERGE=human` it labels a green pull request `ready-for-human` and leaves the merge to a person.

## The Gatekeeper is stricter than the gate

The quality gate can pass with new issues in the pull request: the default gate only counts some of them. The Gatekeeper doesn't merge those. A round is red when any new issue has severity `BLOCKER`, `CRITICAL` or `MAJOR`, or a `BLOCKER`, `HIGH` or `MEDIUM` impact where SonarQube reports impacts, even when the gate passes and the crash matrix is green. That issue goes back to Tirion in the fix prompt like a failing condition.

New issues with severity `MINOR` or `INFO` (or only `LOW` or `INFO` impacts) don't block. The Gatekeeper lists them in its note on the merge: the squash commit's body when it merges, or a comment on the pull request when `AFTERLIFE_MERGE=human` leaves the merge to a person.

Branch protection can't express this rule, because GitHub only sees the gate's check. The Gatekeeper enforces it before it merges.

## Setting it up with `gh`

Save this as `protection.json`. Put the SonarQube check's exact name in the first `context`:

```json
{
  "required_status_checks": {
    "strict": true,
    "checks": [{ "context": "SonarCloud Code Analysis" }, { "context": "test" }]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": null,
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false
}
```

Then apply it:

```sh
gh api --method PUT "repos/{owner}/{repo}/branches/main/protection" --input protection.json
```

`gh` fills in `{owner}/{repo}` from the current checkout. To read the rule back, run `gh api "repos/{owner}/{repo}/branches/main/protection"`.

## What the crew can't do

- `crew/gatekeeper/sonar.ts` only reads the SonarQube Web API: every call is a `GET` to one of `READ_ONLY_ENDPOINTS`. No function marks an issue as a false positive, changes an issue, or changes the quality gate. The tests check that.
- The fix prompt tells Tirion not to mark issues as false positives or won't fix, not to change the quality gate, and not to change `.sonarcloud.properties`.
- The Gatekeeper merges with `--match-head-commit`, so it only merges the commit SonarQube analysed, the crash matrix passed and no blocking new issue held back. Once the rule above is applied, a merge the gate hasn't passed fails on GitHub as well.
