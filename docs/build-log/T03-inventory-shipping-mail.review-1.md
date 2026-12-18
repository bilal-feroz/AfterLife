# T03 review, round 1: SonarQube

Reviewer: Claude Code. `npm run typecheck` passes and `npm test` passes (218 tests), so the code works. But the SonarQube Cloud quality gate on `main` is **red** (new security rating B, the gate needs A), because of this open issue:

| Rule | Severity | Location | Message |
| --- | --- | --- | --- |
| `typescript:S5332` | Minor vulnerability | `services/kit/http.ts:382` | Using http protocol is insecure. Use https instead. |

The code there is `const url = new URL(req.url ?? "/", "http://service.invalid");`. The base is only there so `URL` can parse a path. Nothing is ever sent to it, but SonarQube can't tell that.

What the rule says (from `api/rules/show`):

> Clear-text protocols should not be used

Fix it in the code, not by marking it as a false positive: the event forbids weakening the gate, and the crew's own Gatekeeper never marks issues. For example, parse the path and query without a URL base, or use a base that isn't a clear-text protocol. Then check every other non-test file for the same pattern, including `services/kit/http.ts:459` (`http://${HOST}:${port}`, the address the server reports). A local listener's own address can stay `http://127.0.0.1`. Use a literal loopback host and keep it obvious that nothing leaves the machine.

Keep every test passing and add one for the new path parsing (query strings, encoded characters, a path with no query).
